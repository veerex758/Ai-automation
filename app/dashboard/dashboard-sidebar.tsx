import Link from "next/link";

type ActivePage = "overview" | "workflows" | "business-requests" | "playbooks" | "agents" | "templates" | "integrations" | "connections" | "analytics" | "activity" | "billing" | "settings" | "realestate" | "workspaces" | "dashboards" | "operations" | "decisions" | "providers" | "recovery" | "marketplace-review";

const groups = [
  { label: "WORKSPACE", items: [
    { label: "Overview", icon: "⌂", href: "/dashboard", key: "overview" },
    { label: "Workflows", icon: "↗", href: "/dashboard#workflows", key: "workflows" },
    { label: "Dashboards", icon: "▥", href: "/dashboard/dashboards", key: "dashboards" },
    { label: "Activity logs", icon: "◷", href: "/dashboard/activity", key: "activity" },
    { label: "Business requests", icon: "▤", href: "/dashboard/business-requests", key: "business-requests" },
  ] },
  { label: "BUILD", items: [
    { label: "Playbooks", icon: "◇", href: "/dashboard/playbooks", key: "playbooks" },
    { label: "AI agents", icon: "✺", href: "/dashboard/agents", key: "agents" },
    { label: "Templates", icon: "▧", href: "/dashboard/templates", key: "templates" },
  ] },
  { label: "CONNECT", items: [
    { label: "Integrations", icon: "⌘", href: "/dashboard/integrations", key: "integrations" },
    { label: "Connected accounts", icon: "↗", href: "/dashboard/connections", key: "connections" },
  ] },
  { label: "OPERATIONS", items: [
    { label: "Monitoring", icon: "◉", href: "/dashboard/operations", key: "operations" },
    { label: "Decision inbox", icon: "✓", href: "/dashboard/decisions", key: "decisions" },
    { label: "AI providers", icon: "✳", href: "/dashboard/operations/providers", key: "providers" },
    { label: "Recovery", icon: "↻", href: "/dashboard/operations/recovery", key: "recovery" },
  ] },
  { label: "MANAGE", items: [
    { label: "Real Estate", icon: "⌂", href: "/dashboard/real-estate", key: "realestate" },
    { label: "Workspace & team", icon: "♙", href: "/dashboard/workspaces", key: "workspaces" },
    { label: "Analytics", icon: "▥", href: "/dashboard/analytics", key: "analytics" },
    { label: "Billing", icon: "◇", href: "/dashboard/billing", key: "billing" },
    { label: "Settings", icon: "⚙", href: "/dashboard/settings", key: "settings" },
    { label: "Marketplace review", icon: "✓", href: "/dashboard/marketplace/review", key: "marketplace-review" },
  ] },
] as const;

export default function DashboardSidebar({ activePage, workspaceName = "Your workspace" }: { activePage: ActivePage; workspaceName?: string }) {
  return <aside className="sidebar">
    <Link className="dash-brand" href="/" aria-label="Rexnora home"><img src="/rexnora-lockup.svg" alt="Rexnora" style={{ width: "146px", height: "30px", objectFit: "contain" }} /></Link>
    <Link className="workspace-switch" href="/dashboard/workspaces" aria-label="Manage workspaces and team"><span className="workspace-avatar">{workspaceName.slice(0, 1).toUpperCase()}</span><span className="workspace-copy"><strong>{workspaceName}</strong><small>Workspace</small></span><span className="switch-chevron">⌄</span></Link>
    <nav className="side-nav dashboard-nav" aria-label="Workspace navigation">
      {groups.map(group => <section className="dashboard-nav-group" key={group.label} aria-label={group.label}>
        <div className="sidebar-label">{group.label}</div>
        {group.items.map(item => <Link key={item.key} href={item.href} aria-current={activePage === item.key ? "page" : undefined} className={activePage === item.key ? "side-link selected" : "side-link"}><span className="side-icon">{item.icon}</span>{item.label}</Link>)}
      </section>)}
    </nav>
    <div className="sidebar-bottom"><div className="help-card"><span className="help-icon">✳</span><strong>Build with confidence</strong><p>Describe the outcome, review the process, and choose what happens next.</p><Link href="/dashboard/playbooks/new">Create a Playbook ↗</Link></div></div>
  </aside>;
}
