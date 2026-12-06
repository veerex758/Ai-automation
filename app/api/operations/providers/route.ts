import { NextResponse,type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getOrCreateDefaultWorkspace } from "@/lib/supabase/workspace";
import { hasWorkspacePermission } from "@/lib/supabase/permissions";
export const dynamic="force-dynamic";
const headers={"Cache-Control":"private, no-store"};
type Row={provider:string;model:string;task:string;request_count:number;success_count:number;rate_limit_count:number;overload_count:number;total_latency_ms:number;fallback_count:number;schema_evaluated_count:number;schema_failure_count:number;input_tokens:number;output_tokens:number;credits_charged:number;credits_rolled_back:number};
type ModelBucket={model:string;requests:number;successes:number;rateLimits:number;overloads:number;latency:number;fallbacks:number;schemaSamples:number;schemaFailures:number;inputTokens:number;outputTokens:number};
type ProviderBucket={provider:string;requests:number;successes:number;rateLimits:number;overloads:number;latency:number;fallbacks:number;schemaSamples:number;schemaFailures:number;inputTokens:number;outputTokens:number;charged:number;rolledBack:number;models:Map<string,ModelBucket>};
const n=(v:unknown)=>{const x=Number(v);return Number.isFinite(x)&&x>=0?x:0;};
export async function GET(request:NextRequest){
 try{
  const supabase=await createClient();const {data:{user},error:authError}=await supabase.auth.getUser();
  if(authError||!user)return NextResponse.json({error:"Authentication required."},{status:401,headers});
  const workspace=await getOrCreateDefaultWorkspace(supabase);
  if(!(await hasWorkspacePermission(supabase,workspace.id,user.id,"operations.manage")))return NextResponse.json({error:"Workspace operations.manage permission required."},{status:403,headers});
  const requested=Number(request.nextUrl.searchParams.get("hours")??"168");const hours=[24,168,720].includes(requested)?requested:168;
  const until=new Date(),since=new Date(until.getTime()-hours*3600000);
  const {data,error}=await createAdminClient().rpc("get_ai_provider_health_metrics",{p_workspace_id:workspace.id,p_since:since.toISOString(),p_until:until.toISOString()});
  if(error)throw new Error("AI_PROVIDER_HEALTH_QUERY_FAILED");
  const rows=(Array.isArray(data)?data:[]) as Row[];
  const byProvider=new Map<string,ProviderBucket>();
  let creditsCharged=0,creditsRolledBack=0,agentRunSuccessEvents=0;
  for(const r of rows){
   if(r.provider==="platform"&&r.task==="workflow_generation"){creditsCharged+=n(r.credits_charged);creditsRolledBack+=n(r.credits_rolled_back);}
   if(r.provider!=="platform"&&r.task==="agent_tool_calling")agentRunSuccessEvents+=n(r.credits_charged);
   if(r.provider==="platform"||n(r.request_count)===0)continue;
   let p=byProvider.get(r.provider);
   if(!p){p={provider:r.provider,requests:0,successes:0,rateLimits:0,overloads:0,latency:0,fallbacks:0,schemaSamples:0,schemaFailures:0,inputTokens:0,outputTokens:0,charged:0,rolledBack:0,models:new Map()};byProvider.set(r.provider,p);}
   const requests=n(r.request_count),success=n(r.success_count);
   p.requests+=requests;p.successes+=success;p.rateLimits+=n(r.rate_limit_count);p.overloads+=n(r.overload_count);
   p.latency+=n(r.total_latency_ms);p.fallbacks+=n(r.fallback_count);p.schemaSamples+=n(r.schema_evaluated_count);
   p.schemaFailures+=n(r.schema_failure_count);p.inputTokens+=n(r.input_tokens);p.outputTokens+=n(r.output_tokens);
   p.charged+=n(r.credits_charged);p.rolledBack+=n(r.credits_rolled_back);
   let m=p.models.get(r.model);if(!m){m={model:r.model,requests:0,successes:0,rateLimits:0,overloads:0,latency:0,fallbacks:0,schemaSamples:0,schemaFailures:0,inputTokens:0,outputTokens:0};p.models.set(r.model,m);}
   m.requests+=requests;m.successes+=success;m.rateLimits+=n(r.rate_limit_count);m.overloads+=n(r.overload_count);
   m.latency+=n(r.total_latency_ms);m.fallbacks+=n(r.fallback_count);m.schemaSamples+=n(r.schema_evaluated_count);
   m.schemaFailures+=n(r.schema_failure_count);m.inputTokens+=n(r.input_tokens);m.outputTokens+=n(r.output_tokens);
  }
  const providers=[...byProvider.values()].map(p=>({
   provider:p.provider,requests:p.requests,successRate:p.requests?p.successes/p.requests:null,
   rateLimitCount:p.rateLimits,rateLimitRate:p.requests?p.rateLimits/p.requests:null,overloadCount:p.overloads,overloadRate:p.requests?p.overloads/p.requests:null,averageLatencyMs:p.requests?Math.round(p.latency/p.requests):null,
   fallbackRate:p.requests?p.fallbacks/p.requests:null,schemaFailureRate:p.schemaSamples?p.schemaFailures/p.schemaSamples:null,
   inputTokens:p.inputTokens,outputTokens:p.outputTokens,totalTokens:p.inputTokens+p.outputTokens,
   creditsCharged:p.charged,creditsRolledBack:p.rolledBack,creditRollbackRate:p.charged?p.rolledBack/p.charged:null,
   models:[...p.models.values()].map(m=>({model:m.model,requests:m.requests,successRate:m.requests?m.successes/m.requests:null,
    rateLimitCount:m.rateLimits,rateLimitRate:m.requests?m.rateLimits/m.requests:null,overloadCount:m.overloads,overloadRate:m.requests?m.overloads/m.requests:null,averageLatencyMs:m.requests?Math.round(m.latency/m.requests):null,
    fallbackRate:m.requests?m.fallbacks/m.requests:null,schemaFailureRate:m.schemaSamples?m.schemaFailures/m.schemaSamples:null,
    inputTokens:m.inputTokens,outputTokens:m.outputTokens})),
  })).sort((a,b)=>a.provider.localeCompare(b.provider));
  const finalizedCredits=creditsCharged+creditsRolledBack;
  return NextResponse.json({windowHours:hours,since:since.toISOString(),until:until.toISOString(),generatedAt:new Date().toISOString(),providers,creditsCharged,creditsRolledBack,agentRunSuccessEvents,creditRollbackRate:finalizedCredits?creditsRolledBack/finalizedCredits:null,
   note:"Hourly aggregates only. Credit rollback rate is released workflow-generation reservations divided by all finalized workflow-generation reservations; it is not a refund of a consumed credit. Agent-run allowance is metered at run start; agent run success events are separate provider telemetry, not a customer-credit debit."},{headers});
 }catch{return NextResponse.json({error:"Provider health metrics are temporarily unavailable."},{status:503,headers});}
}
