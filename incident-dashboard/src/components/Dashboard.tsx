"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { io, type Socket } from "socket.io-client"
import ThemeToggle from "@/components/ThemeToggle";
import {
  AlertTriangle,
  ChevronDown,
  Clock,
  Download,
  Eye,
  Filter,
  Flag,
  ListFilter,
  Loader2,
  RefreshCcw,
  Search,
  Settings2,
  ShieldAlert,
  Siren,
  Users,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Separator } from "@/components/ui/separator"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Checkbox } from "@/components/ui/checkbox"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"


type Incident = {
  id?: string
  key?: string
  severity?: string
  status?: string
  description?: string
  summary?: string
  suggestion?: string
  timestamp?: number | string
  service?: string
  owner?: string
  tags?: string[]
  ackAt?: number | string | null
  resolvedAt?: number | string | null
  // allow extra fields from your API without breaking UI
  [key: string]: unknown
}

type SortKey = "newest" | "oldest" | "severity-desc" | "severity-asc"

const severityOrder: Record<string, number> = {
  Critical: 4,
  High: 3,
  Medium: 2,
  Low: 1,
}

const statusPalette: Record<string, string> = {
  Open: "bg-amber-100 text-amber-900 border-amber-200",
  Acknowledged: "bg-sky-100 text-sky-900 border-sky-200",
  Mitigating: "bg-purple-100 text-purple-900 border-purple-200",
  Resolved: "bg-emerald-100 text-emerald-900 border-emerald-200",
}

function severityIcon(sev?: string) {
  if (sev === "Critical") return <Siren className="h-4 w-4 text-red-600" aria-hidden />
  if (sev === "High") return <ShieldAlert className="h-4 w-4 text-rose-600" aria-hidden />
  if (sev === "Medium") return <AlertTriangle className="h-4 w-4 text-amber-600" aria-hidden />
  return <AlertTriangle className="h-4 w-4 text-stone-600" aria-hidden />
}

function formatSince(ts?: number | string) {
  if (!ts) return "—"
  const ms = typeof ts === "string" ? Date.parse(ts) : ts
  if (!ms || Number.isNaN(ms)) return "—"
  const seconds = Math.max(1, Math.floor((Date.now() - ms) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  return `${days}d ago`
}

function coerceTime(n?: number | string | null) {
  if (n === null || n === undefined) return undefined
  const val = typeof n === "string" ? Date.parse(n) : n
  return Number.isNaN(val) ? undefined : val
}

export default function IncidentDashboard() {
  // Base URL: from env or manual override for local testing
  const envApiUrl = process.env.NEXT_PUBLIC_API_URL
  const [baseUrl, setBaseUrl] = useState<string>(envApiUrl ?? "")
  const apiUrl = baseUrl || envApiUrl // prefer user-entered base if provided

  // Data & RT state
  const [incidents, setIncidents] = useState<Incident[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // UI state
  const [query, setQuery] = useState("")
  const [sortBy, setSortBy] = useState<SortKey>("newest")
  const [detail, setDetail] = useState<Incident | null>(null)
  const [selected, setSelected] = useState<Record<string, boolean>>({})
  const [timeRange, setTimeRange] = useState<"24h" | "7d" | "30d" | "all">("7d")

  const [searchTerm, setSearchTerm] = useState(query);

  useEffect(() => {
    const timeout = setTimeout(() => {
      loadIncidents(baseUrl, searchTerm);
    }, 300); // wait 300ms after typing

    return () => clearTimeout(timeout);
  }, [searchTerm]);

  // Filters are derived from data; default: all on
  const allSeverities = useMemo(() => {
    const s = new Set<string>()
    incidents.forEach((i) => i.severity && s.add(i.severity))
    // ensure standard values show up if present in data later
    return Array.from(s).sort((a, b) => (severityOrder[b] ?? 0) - (severityOrder[a] ?? 0))
  }, [incidents])
  const allStatuses = useMemo(() => {
    const s = new Set<string>()
    incidents.forEach((i) => i.status && s.add(i.status))
    return Array.from(s)
  }, [incidents])

  const [sevFilter, setSevFilter] = useState<Record<string, boolean>>({})
  const [statusFilter, setStatusFilter] = useState<Record<string, boolean>>({})

  // Sync filter defaults when data shape changes
  useEffect(() => {
    setSevFilter((prev) => {
      const next: Record<string, boolean> = { ...prev }
      allSeverities.forEach((s) => {
        if (next[s] === undefined) next[s] = true
      })
      return next
    })
    setStatusFilter((prev) => {
      const next: Record<string, boolean> = { ...prev }
      allStatuses.forEach((s) => {
        if (next[s] === undefined) next[s] = s !== "Resolved"
      })
      return next
    })
  }, [allSeverities, allStatuses])

  // Pagination (infinite scroll)
  const [visible, setVisible] = useState(20)
  const loaderRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const node = loaderRef.current
    if (!node) return
    const int = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) setVisible((v) => v + 20)
    })
    int.observe(node)
    return () => int.disconnect()
  }, [])

  // Fetch incidents once base URL is available.
  // useEffect with cleanup prevents race conditions if baseUrl changes rapidly [^1].
  async function loadIncidents(currentBase: string, searchText?: string) {
    setLoading(true);
    setError(null);
  
    try {
      const params = new URLSearchParams();
  
      if (searchText && searchText.trim()) params.set("q", searchText.trim());
      const activeSeverities = Object.keys(sevFilter).filter(k => sevFilter[k]);
      if (activeSeverities.length === 1) params.set("severity", activeSeverities[0]);
  
      const activeStatuses = Object.keys(statusFilter).filter(k => statusFilter[k]);
      if (activeStatuses.length === 1) params.set("status", activeStatuses[0]);
  
      params.set("limit", visible.toString());
  
      const res = await fetch(`${currentBase}/search?${params.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
  
      const data = await res.json();
      setIncidents(Array.isArray(data) ? data : []);
      setSelected({});
    } catch (err: any) {
      setError(err?.message ?? "Failed to load incidents");
    } finally {
      setLoading(false);
    }
  }
  
  
  
  useEffect(() => {
    if (!apiUrl) return;
  
    // Load initial incidents from backend
    loadIncidents(apiUrl);
  
    // Setup WebSocket for live updates
    const socket = io(apiUrl);
  
    socket.on("alert", (newIncident: Incident) => {
      setIncidents((prev) => {
        const key = newIncident.key || newIncident.id;
        const existingIndex = prev.findIndex(
          (inc) => (inc.key || inc.id) === key
        );
        if (existingIndex >= 0) {
          const copy = [...prev];
          copy[existingIndex] = { ...copy[existingIndex], ...newIncident };
          return copy;
        }
        return [newIncident, ...prev];
      });
    });

    socket.on("fixed", (data: Incident) => {
        setIncidents((prev) =>
          prev.map((inc) => (inc.key === data.key ? { ...inc, status: "Resolved" } : inc))
        );
    });

    socket.on("status_update", (data) => {
      setIncidents((prev) =>
        prev.map((inc) =>
          inc.key === data.key ? { ...inc, status: data.status } : inc
        )
      );
    });
  
    return () => {
      socket.disconnect();
    };
  }, [apiUrl]);  

  // Derived filtering/sorting
  const filtered = useMemo(() => {
    const now = Date.now()
    const rangeMs =
      timeRange === "24h"
        ? 24 * 60 * 60 * 1000
        : timeRange === "7d"
          ? 7 * 24 * 60 * 60 * 1000
          : timeRange === "30d"
            ? 30 * 24 * 60 * 60 * 1000
            : Number.POSITIVE_INFINITY

    const q = query.trim().toLowerCase()
    let list = incidents.filter((inc) => {
      const sevOk = inc.severity ? !!sevFilter[inc.severity] : true
      const statusOk = inc.status ? !!statusFilter[inc.status] : true
      const ts = coerceTime(inc.timestamp)
      const timeOk = ts ? now - ts <= rangeMs : true
      const haystack = [
        inc.key,
        inc.severity,
        inc.status,
        inc.description,
        inc.summary,
        inc.suggestion,
        inc.service,
        inc.owner,
        ...(inc.tags ?? []),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
      const searchOk = !q || haystack.includes(q)
      return sevOk && statusOk && timeOk && searchOk
    })

    switch (sortBy) {
      case "newest":
        list = list.sort((a, b) => (coerceTime(b.timestamp) ?? 0) - (coerceTime(a.timestamp) ?? 0))
        break
      case "oldest":
        list = list.sort((a, b) => (coerceTime(a.timestamp) ?? 0) - (coerceTime(b.timestamp) ?? 0))
        break
      case "severity-desc":
        list = list.sort(
          (a, b) =>
            (severityOrder[b.severity ?? ""] ?? 0) - (severityOrder[a.severity ?? ""] ?? 0) ||
            (coerceTime(b.timestamp) ?? 0) - (coerceTime(a.timestamp) ?? 0),
        )
        break
      case "severity-asc":
        list = list.sort(
          (a, b) =>
            (severityOrder[a.severity ?? ""] ?? 0) - (severityOrder[b.severity ?? ""] ?? 0) ||
            (coerceTime(b.timestamp) ?? 0) - (coerceTime(a.timestamp) ?? 0),
        )
        break
    }

    return list
  }, [incidents, query, sevFilter, statusFilter, timeRange, sortBy])

  const visibleRows = filtered.slice(0, visible)

  // Stats
  const stats = useMemo(() => {
    const open = incidents.filter((i) => i.status !== "Resolved")
    const critOpen = open.filter((i) => i.severity === "Critical").length
    const totalOpen = open.length
    const withAck = incidents.filter((i) => coerceTime(i.ackAt))
    const resolved = incidents.filter((i) => coerceTime(i.resolvedAt))
    const mtta =
      withAck.length > 0
        ? Math.round(
            withAck.reduce((acc, i) => {
              const ts = coerceTime(i.timestamp) ?? 0
              const ack = coerceTime(i.ackAt) ?? ts
              return acc + Math.max(0, (ack - ts) / 60000)
            }, 0) / withAck.length,
          )
        : 0
    const mttr =
      resolved.length > 0
        ? Math.round(
            resolved.reduce((acc, i) => {
              const ts = coerceTime(i.timestamp) ?? 0
              const r = coerceTime(i.resolvedAt) ?? ts
              return acc + Math.max(0, (r - ts) / 60000)
            }, 0) / resolved.length,
          )
        : 0
    return { totalOpen, critOpen, mtta, mttr }
  }, [incidents])

  // Selection helpers
  const allVisibleSelected = useMemo(() => {
    if (visibleRows.length === 0) return false
    return visibleRows.every((r, idx) => selected[(r.id as string) ?? (r.key as string) ?? `row-${idx}`])
  }, [visibleRows, selected])

  function toggleSelectAllVisible() {
    const next: Record<string, boolean> = { ...selected }
    const flag = !allVisibleSelected
    visibleRows.forEach((r, idx) => {
      const key = (r.id as string) ?? (r.key as string) ?? `row-${idx}`
      next[key] = flag
    })
    setSelected(next)
  }

  function exportCSV() {
    const header = [
      "key",
      "severity",
      "status",
      "description",
      "summary",
      "suggestion",
      "timestamp",
      "service",
      "owner",
      "tags",
    ]
    const rows = filtered.map((i) => [
      i.key ?? i.id ?? "",
      i.severity ?? "",
      i.status ?? "",
      (i.description ?? "").toString().replace(/\n/g, " "),
      i.summary ?? "",
      i.suggestion ?? "",
      i.timestamp ? new Date(coerceTime(i.timestamp) ?? 0).toISOString() : "",
      i.service ?? "",
      i.owner ?? "",
      (i.tags ?? []).join("|"),
    ])
    const csv = [header, ...rows].map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n")
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `incidents-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  function clearFilters() {
    setQuery("")
    setSortBy("newest")
    // keep severity/status defaults (recomputed from data), only toggle all to true/standard
    setSevFilter((prev) => Object.fromEntries(Object.keys(prev).map((k) => [k, true])))
    setStatusFilter((prev) => Object.fromEntries(Object.keys(prev).map((k) => [k, k !== "Resolved"])))
    setTimeRange("7d")
    setVisible(20)
  }

  return (
    <div className="flex flex-col gap-6 p-5">
      <header className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div>
          <h1 className="text-2xl font-bold">{"🚨 Incident Dashboard"}</h1>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => apiUrl && loadIncidents(apiUrl)}
            disabled={!apiUrl || loading}
          >
            <RefreshCcw className={`mr-2 h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </Button>
          <Button variant="outline" size="sm" onClick={exportCSV} disabled={filtered.length === 0}>
            <Download className="mr-2 h-4 w-4" />
            Export CSV
          </Button>
        </div>
      </header>
      {/* <ThemeToggle /> */}
      <section className="grid gap-4 md:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base font-medium flex items-center gap-2">
              <ListFilter className="h-4 w-4" /> Open Incidents
            </CardTitle>
            <CardDescription>Currently not resolved</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">{stats.totalOpen}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base font-medium flex items-center gap-2">
              <Siren className="h-4 w-4 text-red-600" /> Critical Open
            </CardTitle>
            <CardDescription>{"Critical incidents still active"}</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">{stats.critOpen}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base font-medium flex items-center gap-2">
              <Clock className="h-4 w-4" /> MTTA
            </CardTitle>
            <CardDescription>Avg minutes to acknowledge</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">{stats.mtta}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base font-medium flex items-center gap-2">
              <Clock className="h-4 w-4" /> MTTR
            </CardTitle>
            <CardDescription>Avg minutes to resolve</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">{stats.mttr}</div>
          </CardContent>
        </Card>
      </section>

      <section className="rounded-lg border bg-card">
        <div className="flex flex-col gap-3 p-4 md:flex-row md:items-center md:justify-between">
          <div className="flex flex-1 items-center gap-2">
            <div className="relative w-full md:max-w-sm">
              <Search className="absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={searchTerm}
                onChange={(e) => {
                  setSearchTerm(e.target.value);
                  setVisible(20);
                }}
                placeholder="Search incidents, services, owners, tags..."
                className="pl-8"
                aria-label="Search incidents"
              />
            </div>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline">
                  <Filter className="mr-2 h-4 w-4" />
                  Severity
                  <ChevronDown className="ml-2 h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="bg-white text-black shadow-lg rounded-md z-50 w-52">
                <DropdownMenuLabel>Filter severity</DropdownMenuLabel>
                <DropdownMenuSeparator />
                {allSeverities.length === 0 && (
                  <div className="px-2 py-1.5 text-xs text-muted-foreground">No severity in data</div>
                )}
                {allSeverities.map((s) => (
                  <DropdownMenuCheckboxItem
                    key={s}
                    checked={!!sevFilter[s]}
                    onCheckedChange={(v) => setSevFilter((prev) => ({ ...prev, [s]: Boolean(v) }))}
                  >
                    <span className="z-50 flex items-center gap-2">
                      {severityIcon(s)}
                      {s}
                    </span>
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline">
                  <Settings2 className="mr-2 h-4 w-4" />
                  Status
                  <ChevronDown className="ml-2 h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="bg-white text-black shadow-lg rounded-md z-50 w-52">
                <DropdownMenuLabel>Filter status</DropdownMenuLabel>
                <DropdownMenuSeparator />
                {allStatuses.length === 0 && (
                  <div className="px-2 py-1.5 text-xs text-muted-foreground">No status in data</div>
                )}
                {allStatuses.map((s) => (
                  <DropdownMenuCheckboxItem
                    key={s}
                    checked={!!statusFilter[s]}
                    onCheckedChange={(v) => setStatusFilter((prev) => ({ ...prev, [s]: Boolean(v) }))}
                  >
                    {s}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline">
                  <Clock className="mr-2 h-4 w-4" />
                  Range
                  <ChevronDown className="ml-2 h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="bg-white text-black shadow-lg rounded-md z-50 w-40">
                {(["24h", "7d", "30d", "all"] as const).map((r) => (
                  <DropdownMenuItem key={r} onClick={() => setTimeRange(r)}>
                    {r.toUpperCase()}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline">
                  <ListFilter className="mr-2 h-4 w-4" />
                  Sort
                  <ChevronDown className="ml-2 h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="bg-white text-black shadow-lg rounded-md z-5 w-56">
                <DropdownMenuItem onClick={() => setSortBy("newest")}>Newest first</DropdownMenuItem>
                <DropdownMenuItem onClick={() => setSortBy("oldest")}>Oldest first</DropdownMenuItem>
                <DropdownMenuItem onClick={() => setSortBy("severity-desc")}>Severity: High → Low</DropdownMenuItem>
                <DropdownMenuItem onClick={() => setSortBy("severity-asc")}>Severity: Low → High</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <Button variant="ghost" onClick={clearFilters}>
              Clear
            </Button>
          </div>

        <div className="text-xs text-muted-foreground">
            {filtered.length} {filtered.length == 1 ? 'result' : 'results' } {loading && <span className="ml-2">· Loading…</span>}
          </div>
        </div>

        <Separator />

        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-[45px]">
                  <Checkbox
                    aria-label="Select all visible incidents"
                    checked={allVisibleSelected}
                    onCheckedChange={toggleSelectAllVisible}
                  />
                </TableHead>
                <TableHead className="min-w-[120px]">Incident</TableHead>
                <TableHead className="min-w-[120px]">Severity</TableHead>
                <TableHead className="min-w-[120px]">Status</TableHead>
                <TableHead className="min-w-[240px]">Description</TableHead>
                <TableHead className="min-w-[140px]">Service</TableHead>
                <TableHead className="min-w-[120px]">Owner</TableHead>
                <TableHead className="min-w-[100px]">Age</TableHead>
                <TableHead className="min-w-[120px] text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleRows.map((inc, idx) => {
                const rowKey = (inc.key as string) ?? (inc.id as string) ?? `${idx}`
                return (
                  <TableRow key={rowKey} className={inc.severity === "Critical" ? "bg-red-50/40" : ""}>
                    <TableCell className="align-top">
                      <Checkbox
                        aria-label={`Select ${inc.key ?? "incident"}`}
                        checked={!!selected[rowKey]}
                        onCheckedChange={(v) => setSelected((prev) => ({ ...prev, [rowKey]: Boolean(v) }))}
                      />
                    </TableCell>
                    <TableCell className="align-top">
                      <div className="font-mono text-xs text-muted-foreground">{inc.key ?? inc.id ?? "—"}</div>
                    </TableCell>
                    <TableCell className="align-top">
                      <div className="inline-flex items-center gap-2 rounded-md border px-2 py-1 text-sm">
                        {severityIcon(inc.severity)}
                        {inc.severity ?? "—"}
                      </div>
                    </TableCell>
                    <TableCell className="align-top">
                      <span
                        className={`inline-flex items-center rounded border px-2 py-1 text-xs ${
                          statusPalette[inc.status ?? ""] ?? "bg-muted text-foreground/80 border-muted-foreground/20"
                        }`}
                      >
                        {inc.status ?? "—"}
                      </span>
                    </TableCell>
                    <TableCell className="align-top">
                      <div className="font-medium">{inc.description ?? "—"}</div>
                      {inc.summary && <p className="italic text-xs text-muted-foreground mt-1">{inc.summary}</p>}
                      {inc.suggestion && (
                        <p className="text-xs mt-1">
                          <span className="font-semibold">Suggestion:</span> {inc.suggestion}
                        </p>
                      )}
                      {inc.tags && inc.tags.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1">
                          {inc.tags.map((t) => (
                            <Badge key={t} variant="secondary" className="text-xs">
                              {t}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="align-top">
                      <div className="flex items-center gap-2">
                        <Flag className="h-4 w-4 text-muted-foreground" />
                        <span className="text-sm">{inc.service ?? "—"}</span>
                      </div>
                    </TableCell>
                    <TableCell className="align-top">
                      <div className="flex items-center gap-2">
                        <Users className="h-4 w-4 text-muted-foreground" />
                        <span className="text-sm">{inc.owner ?? "Unassigned"}</span>
                      </div>
                    </TableCell>
                    <TableCell className="align-top">
                      <span className="text-sm">{formatSince(coerceTime(inc.timestamp))}</span>
                    </TableCell>
                    <TableCell className="align-top text-right">
                      <div className="flex justify-end gap-2">
                        <Button variant="ghost" size="icon" onClick={() => setDetail(inc)} aria-label="View details">
                          <Eye className="h-4 w-4" />
                        </Button>
                        {/* Local-only actions (no new endpoints called) */}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon" aria-label="Change status">
                              <ChevronDown className="h-4 w-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="bg-white text-black shadow-lg rounded-md z-50">
                            {["Open", "Acknowledged", "Mitigating", "Resolved"].map((s) => (
                                <DropdownMenuItem
                                key={s}
                                onClick={async () => {
                                    // Use update_status for manual changes
                                    await fetch(`${apiUrl}/update_status/${inc.key}`, {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({ status: s }),
                                    });
                                }}
                                aria-label={`Set status to ${s}`}
                                >
                                {s}
                                </DropdownMenuItem>
                            ))}
                            </DropdownMenuContent>

                        </DropdownMenu>
                      </div>
                    </TableCell>
                  </TableRow>
                )
              })}
              {visibleRows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={9}>
                    <div className="flex items-center justify-center gap-2 py-10 text-muted-foreground">
                      {loading ? (
                        <>
                          <Loader2 className="h-4 w-4 animate-spin" /> <span>{"Loading incidents..."}</span>
                        </>
                      ) : error ? (
                        <>
                          <AlertTriangle className="h-4 w-4" /> <span>{error}</span>
                        </>
                      ) : (
                        <>
                          <AlertTriangle className="h-4 w-4" /> <span>{"No incidents match your filters."}</span>
                        </>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <div ref={loaderRef} className="h-10 w-full flex items-center justify-center">
          {visible < filtered.length ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading more...
            </div>
          ) : (
            <div className="py-3 text-center text-xs text-muted-foreground">End of list</div>
          )}
        </div>
      </section>

      <Sheet open={!!detail} onOpenChange={(open) => !open && setDetail(null)}>
        <SheetContent side="right" className="w-full sm:max-w-md">
          {detail && (
            <>
              <SheetHeader>
                <SheetTitle className="flex items-center justify-between">
                  <span className="font-mono text-xs text-muted-foreground">{(detail.key as string) ?? detail.id}</span>
                  <span
                    className={`inline-flex items-center rounded border px-2 py-1 text-xs ${
                      statusPalette[detail.status ?? ""] ?? "bg-muted text-foreground/80 border-muted-foreground/20"
                    }`}
                  >
                    {detail.status ?? "—"}
                  </span>
                </SheetTitle>
                <SheetDescription className="flex items-center gap-2">
                  <span className="inline-flex items-center gap-2 rounded-md border px-2 py-1 text-sm">
                    {severityIcon(detail.severity)}
                    {detail.severity ?? "—"}
                  </span>
                </SheetDescription>
              </SheetHeader>

              <div className="mt-4 space-y-4">
                <div>
                  <h3 className="text-sm font-semibold">Description</h3>
                  <p className="text-sm mt-1">{detail.description ?? "—"}</p>
                </div>
                {detail.summary && (
                  <div>
                    <h3 className="text-sm font-semibold">Summary</h3>
                    <p className="text-sm mt-1 italic text-muted-foreground">{detail.summary}</p>
                  </div>
                )}
                {detail.suggestion && (
                  <div>
                    <h3 className="text-sm font-semibold">Suggestion</h3>
                    <p className="text-sm mt-1">{detail.suggestion}</p>
                  </div>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <h3 className="text-sm font-semibold">Service</h3>
                    <p className="text-sm mt-1">{detail.service ?? "—"}</p>
                  </div>
                  <div>
                    <h3 className="text-sm font-semibold">Owner</h3>
                    <p className="text-sm mt-1">{detail.owner ?? "Unassigned"}</p>
                  </div>
                </div>
                <div>
                  <h3 className="text-sm font-semibold">Timeline</h3>
                  <ul className="mt-2 space-y-2 text-sm">
                    <li>
                      <span className="font-medium">Detected</span>{" "}
                      <span className="text-muted-foreground">
                        — {detail.timestamp ? new Date(coerceTime(detail.timestamp) ?? 0).toLocaleString() : "—"}
                      </span>
                    </li>
                    {detail.ackAt && (
                      <li>
                        <span className="font-medium">Acknowledged</span>{" "}
                        <span className="text-muted-foreground">
                          — {new Date(coerceTime(detail.ackAt) ?? 0).toLocaleString()}
                        </span>
                      </li>
                    )}
                    {detail.resolvedAt && (
                      <li>
                        <span className="font-medium">Resolved</span>{" "}
                        <span className="text-muted-foreground">
                          — {new Date(coerceTime(detail.resolvedAt) ?? 0).toLocaleString()}
                        </span>
                      </li>
                    )}
                  </ul>
                </div>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>

    </div>
  )
}