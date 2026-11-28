import type { AIProviderId, AITask } from "../types";
export type AIProviderHealthProvider = AIProviderId | "openai" | "platform";
export type AIProviderAttemptMetric = {
  workspaceId:string; provider:Exclude<AIProviderHealthProvider,"platform">; model:string; task:AITask; outcome:"success"|"failure";
  statusCode?:number|null; latencyMs:number; fallbackUsed:boolean; schemaEvaluated:boolean;
  schemaFailure:boolean; inputTokens:number; outputTokens:number;
};
export type AIProviderCreditMetric = {
  workspaceId:string; provider:AIProviderHealthProvider; model:string; task:AITask;
  action:"charged"|"rolled_back"; credits:number;
};
export interface AIProviderHealthMetricsStore {
  recordAttempt(event:AIProviderAttemptMetric):Promise<void>;
  recordCredit(event:AIProviderCreditMetric):Promise<void>;
}
type RpcClient={rpc(name:string,args:Record<string,unknown>):Promise<{error:unknown|null}>};
type RpcClientFactory=()=>Promise<RpcClient>;
const SAFE_MODEL=/^[A-Za-z0-9@._:/-]{1,120}$/;
const TASKS=new Set<AITask>(["workflow_generation","workflow_schema_repair","workflow_debugging","lead_qualification","email_drafting","data_extraction","summarization","agent_tool_calling"]);
const validProvider=(v:unknown):v is AIProviderHealthProvider=>v==="gemini"||v==="groq"||v==="cloudflare"||v==="openai"||v==="platform";
const validModel=(v:unknown):v is string=>typeof v==="string"&&SAFE_MODEL.test(v);
const bounded=(v:unknown,max:number)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0&&v<=max?v:0;
/** Aggregate event contract intentionally has no prompt, credential, contact, lead, user or request fields. */
export class SupabaseAIProviderHealthMetricsStore implements AIProviderHealthMetricsStore {
  constructor(private readonly clientFactory?:RpcClientFactory){}
  private async client():Promise<RpcClient>{
    if(this.clientFactory)return this.clientFactory();
    const {createAdminClient}=await import("../../supabase/admin");
    return createAdminClient() as unknown as RpcClient;
  }
  private async write(workspaceId:string,event:Record<string,unknown>):Promise<void>{
    const {error}=await (await this.client()).rpc("record_ai_provider_health_metric",{p_workspace_id:workspaceId,p_event:event});
    if(error)throw new Error("AI_PROVIDER_HEALTH_METRICS_WRITE_FAILED");
  }
  async recordAttempt(e:AIProviderAttemptMetric):Promise<void>{
    if(typeof e.workspaceId!=="string"||!/^[0-9a-f-]{36}$/i.test(e.workspaceId)||!validProvider(e.provider)||!validModel(e.model)||!TASKS.has(e.task))throw new Error("INVALID_AI_PROVIDER_HEALTH_ATTEMPT");
    const statusCode=Number.isSafeInteger(e.statusCode)&&(e.statusCode??0)>=100&&(e.statusCode??0)<=599?e.statusCode:null;
    const schemaEvaluated=e.schemaEvaluated===true;
    await this.write(e.workspaceId,{
      kind:"attempt",provider:e.provider,model:e.model,task:e.task,outcome:e.outcome==="success"?"success":"failure",
      status_code:statusCode,latency_ms:bounded(e.latencyMs,600000),fallback_used:e.fallbackUsed===true,
      schema_evaluated:schemaEvaluated,schema_failure:schemaEvaluated&&e.schemaFailure===true,
      input_tokens:bounded(e.inputTokens,1000000000),output_tokens:bounded(e.outputTokens,1000000000),
    });
  }
  async recordCredit(e:AIProviderCreditMetric):Promise<void>{
    if(typeof e.workspaceId!=="string"||!/^[0-9a-f-]{36}$/i.test(e.workspaceId)||!validProvider(e.provider)||!validModel(e.model)||!TASKS.has(e.task)||!["charged","rolled_back"].includes(e.action)||!Number.isSafeInteger(e.credits)||e.credits<1||e.credits>1000000||(e.provider==="platform"&&(e.model!=="credit-reservation"||e.task!=="workflow_generation")))throw new Error("INVALID_AI_PROVIDER_CREDIT_METRIC");
    await this.write(e.workspaceId,{kind:"credit",provider:e.provider,model:e.model,task:e.task,action:e.action,credits:e.credits});
  }
}
let defaultStore:SupabaseAIProviderHealthMetricsStore|undefined;
export async function recordAIProviderAttemptMetric(event:AIProviderAttemptMetric):Promise<void>{
  try{defaultStore??=new SupabaseAIProviderHealthMetricsStore();await defaultStore.recordAttempt(event);}catch{/* telemetry never blocks provider calls */}
}
export async function recordAIProviderCreditLifecycle(event:AIProviderCreditMetric):Promise<void>{
  try{defaultStore??=new SupabaseAIProviderHealthMetricsStore();await defaultStore.recordCredit(event);}catch{/* telemetry never changes billing */}
}
