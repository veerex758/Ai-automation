import "server-only";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { getOrCreateDefaultWorkspace, type WorkspaceSummary } from "@/lib/supabase/workspace";
import { hasWorkspacePermission } from "@/lib/supabase/permissions";

export type AIProviderManagerAccess =
  | { ok: true; supabase: SupabaseClient; user: User; workspace: WorkspaceSummary }
  | { ok: false; status: 401 | 403; message: string };

export async function getAIProviderManagerAccess(): Promise<AIProviderManagerAccess> {
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) return { ok: false, status: 401, message: "Authentication required." };
  const workspace = await getOrCreateDefaultWorkspace(supabase);
  if (!(await hasWorkspacePermission(supabase, workspace.id, user.id, "operations.manage"))) {
    return { ok: false, status: 403, message: "Workspace operations.manage permission required." };
  }
  return { ok: true, supabase, user, workspace };
}
