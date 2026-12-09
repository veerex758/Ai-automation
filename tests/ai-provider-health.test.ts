import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {SupabaseAIProviderHealthMetricsStore} from "../lib/ai/observability/provider-health";
const workspaceId="123e4567-e89b-42d3-a456-426614174000";
test("provider health writes only aggregate-safe attempt fields",async()=>{
 let name="",args:Record<string,unknown>={};
 const store=new SupabaseAIProviderHealthMetricsStore(async()=>({rpc:async(n,a)=>{name=n;args=a;return{error:null};}}));
 await store.recordAttempt({workspaceId,provider:"gemini",model:"gemini-3.8-flash",task:"workflow_generation",outcome:"failure",statusCode:429,latencyMs:1200,fallbackUsed:true,schemaEvaluated:true,schemaFailure:true,inputTokens:12,outputTokens:4});
 assert.equal(name,"record_ai_provider_health_metric");assert.equal(args.p_workspace_id,workspaceId);
 assert.deepEqual(args.p_event,{kind:"attempt",provider:"gemini",model:"gemini-3.8-flash",task:"workflow_generation",outcome:"failure",status_code:429,latency_ms:1200,fallback_used:true,schema_evaluated:true,schema_failure:true,input_tokens:12,output_tokens:4});
 assert.doesNotMatch(JSON.stringify(args),/prompt|lead|apiKey|credential|email/i);
});
test("credit telemetry records only explicit charge/rollback counters",async()=>{
 let args:Record<string,unknown>={};const store=new SupabaseAIProviderHealthMetricsStore(async()=>({rpc:async(_n,a)=>{args=a;return{error:null};}}));
 await store.recordCredit({workspaceId,provider:"platform",model:"credit-reservation",task:"workflow_generation",action:"rolled_back",credits:1});
 assert.deepEqual(args.p_event,{kind:"credit",provider:"platform",model:"credit-reservation",task:"workflow_generation",action:"rolled_back",credits:1});
});
test("provider telemetry rejects malformed identifiers, models and credit amounts",async()=>{
 const store=new SupabaseAIProviderHealthMetricsStore(async()=>({rpc:async()=>({error:null})}));
 await assert.rejects(store.recordAttempt({workspaceId,provider:"gemini",model:"unsafe model",task:"summarization",outcome:"success",latencyMs:1,fallbackUsed:false,schemaEvaluated:false,schemaFailure:false,inputTokens:0,outputTokens:0}));
 await assert.rejects(store.recordCredit({workspaceId,provider:"platform",model:"credit-reservation",task:"summarization",action:"charged",credits:-1}));
});
test("provider dashboard API requires workspace operations.manage and uses aggregate RPC only",async()=>{
 const source=await readFile(new URL("../app/api/operations/providers/route.ts",import.meta.url),"utf8");
 assert.match(source,/supabase\.auth\.getUser\(\)/);
 assert.match(source,/hasWorkspacePermission\(supabase,workspace\.id,user\.id,"operations\.manage"\)/);
 assert.match(source,/get_ai_provider_health_metrics/);
 assert.match(source,/r.provider==="platform"\&\&r.task==="workflow_generation"/);
 assert.match(source,/agentRunSuccessEvents/);
 assert.match(source,/private, no-store/);
 assert.doesNotMatch(source,/select\(["'][^"']*(prompt|lead|email|credential|api_key)/i);
});
