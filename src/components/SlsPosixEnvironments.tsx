/**
 * SlsPosixEnvironments — launch and use POSIX/Linux environments from the
 * Navigator UI.
 *
 * The kernel's POSIX-Environments control plane (net/http.c) exposes:
 *   GET  /api/partitions                         -- pick a target partition
 *   GET  /api/partition/{id}/env                 -- live environment consoles
 *   POST /api/partition/{id}/env  {"index": N}   -- create a POSIX env in that partition
 *   POST /api/partition/{id}/env/destroy {"env_id": N}
 *   GET  /api/partition/{id}/env/{env_id}/console        -- drain new output
 *   POST /api/partition/{id}/env/{env_id}/console {"input": "..."}
 *
 * Each environment is a Linux-personality POSIX sidecar pair
 * (aerosls.posix.<index> + drv.ramdisk.<index>) placed in the chosen partition
 * by init's environment manager. The console is line-based and its read half
 * is destructive: every GET returns only output written since the last read.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  TerminalSquare, Play, Trash2, RefreshCw, AlertTriangle, Plus,
} from "lucide-react";
import { authFetch } from "../lib/apiFetch";

interface PartitionRow {
  id: number;
  name: string;
}

interface EnvRow {
  env_id: number;
  index: number;
  posix_pid: number;
  dropped: number;
  checkpointed?: string; // "true" | "false"
}

interface EnvListResponse {
  ok?: string;
  envs?: EnvRow[];
  error?: string;
}

interface EnvActionResponse {
  ok?: string;
  env_id?: number;
  partition?: number;
  error?: string;
}

interface ConsoleReadResponse {
  ok?: string;
  output?: string;
  error?: string;
}

interface ConsoleWriteResponse {
  ok?: string;
  queued?: number;
  error?: string;
}

interface AttachedConsole {
  partition: number;
  env: EnvRow;
}

interface ConsoleContextMenu {
  x: number;
  y: number;
  selectedText: string;
  inputStart: number;
  inputEnd: number;
}

function okStr(v: unknown): boolean {
  return v === "true";
}

async function readBody(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { error: text };
  }
}

async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the older copy path when clipboard permission is refused.
  }
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    previousFocus?.focus();
    return copied;
  } catch {
    previousFocus?.focus();
    return false;
  }
}

async function readClipboardText(): Promise<string | null> {
  try {
    if (navigator.clipboard?.readText) return await navigator.clipboard.readText();
  } catch {
    // Permission refused: caller tells the user to use the native paste path.
  }
  return null;
}

const DESTROY_POLL_INTERVAL_MS = 400;
const DESTROY_WAIT_TIMEOUT_MS = 15000;

// The shell prints its own prompt into the console stream. Strip those from the
// scrollback and show one live prompt at the bottom instead, so the cursor sits
// inside the terminal on a single prompt line.
const DEFAULT_PROMPT = "root@aerosls:/# ";
const PROMPT_RE = /root@aerosls:[^\r\n]*?# /g;

function splitPrompts(text: string, lastPrompt: { current: string }): string {
  return text.replace(PROMPT_RE, match => {
    lastPrompt.current = match;
    return "";
  });
}

type RefreshResult =
  | { ok: true; envs: Record<number, EnvRow[]> }
  | { ok: false; reason: "api-missing" | "error"; message: string };

export default function SlsPosixEnvironments() {
  const [partitions, setPartitions] = useState<PartitionRow[]>([]);
  const [envsByPart, setEnvsByPart] = useState<Record<number, EnvRow[]>>({});
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [apiMissing, setApiMissing] = useState(false);

  // Launch form
  const [targetPartition, setTargetPartition] = useState<string>("");
  const [indexInput, setIndexInput] = useState("1");
  const [creating, setCreating] = useState(false);
  const [createMessage, setCreateMessage] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);

  // Console
  const [attached, setAttached] = useState<AttachedConsole | null>(null);
  const [consoleText, setConsoleText] = useState("");
  const [consoleError, setConsoleError] = useState<string | null>(null);
  const [inputLine, setInputLine] = useState("");
  const [prompt, setPrompt] = useState(DEFAULT_PROMPT);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [sendNote, setSendNote] = useState<string | null>(null);
  const [destroyingId, setDestroyingId] = useState<number | null>(null);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [consoleNotice, setConsoleNotice] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ConsoleContextMenu | null>(null);

  const consoleBoxRef = useRef<HTMLDivElement | null>(null);
  const outputRef = useRef<HTMLPreElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const termInputRef = useRef<HTMLInputElement | null>(null);
  const promptRef = useRef(DEFAULT_PROMPT);
  const drainBusy = useRef(false);
  const followConsoleRef = useRef(true);
  const pendingCaretRef = useRef<number | null>(null);

  const refresh = useCallback(async (): Promise<RefreshResult> => {
    setLoading(true);
    setFetchError(null);
    try {
      const pres = await authFetch("/api/partitions");
      const pj = await readBody(pres);
      if (!pres.ok) {
        throw new Error(pj.error || `/api/partitions failed (HTTP ${pres.status})`);
      }
      const parts: PartitionRow[] = Array.isArray(pj.partitions) ? pj.partitions : [];
      setPartitions(parts);
      setTargetPartition(prev => {
        if (prev !== "" && parts.some(p => String(p.id) === prev)) return prev;
        const tenant = parts.find(p => p.id !== 0) || parts[0];
        return tenant ? String(tenant.id) : "";
      });

      const next: Record<number, EnvRow[]> = {};
      let missing = false;
      for (const p of parts) {
        const r = await authFetch(`/api/partition/${p.id}/env`);
        const j: EnvListResponse = await readBody(r);
        if (r.status === 404) { missing = true; break; }
        if (!r.ok) {
          throw new Error(j.error || `/api/partition/${p.id}/env failed (HTTP ${r.status})`);
        }
        next[p.id] = Array.isArray(j.envs) ? j.envs : [];
      }
      if (missing) {
        setApiMissing(true);
        setEnvsByPart({});
        return {
          ok: false,
          reason: "api-missing",
          message: "Environment API not found on this node (HTTP 404).",
        };
      }
      setApiMissing(false);
      setEnvsByPart(next);
      return { ok: true, envs: next };
    } catch (e: any) {
      const message = e?.message || String(e);
      setFetchError(message);
      return { ok: false, reason: "error", message };
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const drainConsole = useCallback(async (partition: number, envId: number) => {
    if (drainBusy.current) return;
    drainBusy.current = true;
    try {
      const r = await authFetch(`/api/partition/${partition}/env/${envId}/console`);
      const j: ConsoleReadResponse = await readBody(r);
      if (!r.ok || !okStr(j.ok)) {
        setConsoleError(j.error || `Console read failed (HTTP ${r.status})`);
      } else {
        setConsoleError(null);
        if (j.output) {
          const piece = splitPrompts(j.output, promptRef);
          if (promptRef.current) setPrompt(prev => (prev === promptRef.current ? prev : promptRef.current));
          if (piece) setConsoleText(prev => (prev + piece).slice(-200000));
        }
      }
    } catch (e: any) {
      setConsoleError(e?.message || String(e));
    } finally {
      drainBusy.current = false;
    }
  }, []);

  useEffect(() => {
    if (!attached) return;
    const { partition, env } = attached;
    drainConsole(partition, env.env_id);
    const id = window.setInterval(() => { drainConsole(partition, env.env_id); }, 1500);
    return () => window.clearInterval(id);
  }, [attached, drainConsole]);

  const isConsoleAtBottom = (el: HTMLDivElement) =>
    el.scrollHeight - el.scrollTop - el.clientHeight <= 24;

  const handleConsoleScroll = () => {
    const el = consoleBoxRef.current;
    if (!el) return;
    const atBottom = isConsoleAtBottom(el);
    followConsoleRef.current = atBottom;
    if (atBottom) setShowJumpToLatest(false);
  };

  const jumpConsoleToBottom = () => {
    const el = consoleBoxRef.current;
    if (!el) return;
    followConsoleRef.current = true;
    setShowJumpToLatest(false);
    el.scrollTop = el.scrollHeight;
  };

  const getInputSelection = () => {
    const el = termInputRef.current;
    if (!el || document.activeElement !== el) return { start: 0, end: 0, text: "" };
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? start;
    const hasRange = end > start;
    return { start, end, text: hasRange ? inputLine.slice(start, end) : "" };
  };

  const getSelectedConsoleText = () => {
    const inputSel = getInputSelection();
    if (inputSel.text) return inputSel.text;
    const sel = window.getSelection();
    if (sel && sel.toString() && sel.anchorNode && consoleBoxRef.current?.contains(sel.anchorNode)) {
      return sel.toString();
    }
    return "";
  };

  const focusInputAt = (pos: number) => {
    const el = termInputRef.current;
    if (!el) return;
    window.setTimeout(() => {
      el.focus();
      el.setSelectionRange(pos, pos);
    }, 0);
  };

  const insertTextIntoInput = (raw: string) => {
    if (sending) return;
    const cleaned = raw.replace(/\r\n?|\n/g, " ");
    const el = termInputRef.current;
    const active = document.activeElement === el;
    const start = active ? (el?.selectionStart ?? inputLine.length) : inputLine.length;
    const end = active ? (el?.selectionEnd ?? start) : start;
    const next = inputLine.slice(0, start) + cleaned + inputLine.slice(end);
    if (next !== inputLine) pendingCaretRef.current = start + cleaned.length;
    setInputLine(next);
    setConsoleNotice(null);
    focusInputAt(start + cleaned.length);
  };

  const handleCopySelection = async (textOverride?: string) => {
    const selected = textOverride ?? getSelectedConsoleText();
    setContextMenu(null);
    if (!selected) {
      setConsoleNotice("Select console text to copy.");
      return;
    }
    const copied = await writeClipboardText(selected);
    setConsoleNotice(copied
      ? "Copied selection to clipboard."
      : "Clipboard access was refused. Use Ctrl+C or the browser menu.");
  };

  const handleCutSelection = async (range?: { start: number; end: number }) => {
    const selection = range ?? getInputSelection();
    setContextMenu(null);
    if (selection.end <= selection.start) {
      setConsoleNotice("Select input text to cut.");
      return;
    }
    const selected = inputLine.slice(selection.start, selection.end);
    const copied = await writeClipboardText(selected);
    if (!copied) {
      setConsoleNotice("Clipboard access was refused. Use Ctrl+X or the browser menu.");
      return;
    }
    const next = inputLine.slice(0, selection.start) + inputLine.slice(selection.end);
    if (next !== inputLine) pendingCaretRef.current = selection.start;
    setInputLine(next);
    focusInputAt(selection.start);
    setConsoleNotice("Cut selection from input.");
  };

  const handlePasteFromClipboard = async () => {
    setContextMenu(null);
    const text = await readClipboardText();
    if (text === null) {
      setConsoleNotice("Clipboard paste was refused. Use Ctrl+V or the browser menu.");
      return;
    }
    insertTextIntoInput(text);
  };

  const handleInputPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    if (sending) return;
    e.preventDefault();
    insertTextIntoInput(e.clipboardData.getData("text/plain"));
  };

  const handleConsoleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === "c") {
      const selected = getSelectedConsoleText();
      if (!selected) return;
      e.preventDefault();
      void handleCopySelection(selected);
      return;
    }
    if (key === "x") {
      const selection = getInputSelection();
      if (selection.end <= selection.start) return;
      e.preventDefault();
      void handleCutSelection(selection);
      return;
    }
    if (key === "v") {
      if (e.target === termInputRef.current) return;
      e.preventDefault();
      void handlePasteFromClipboard();
    }
  };

  const handleConsoleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const input = termInputRef.current;
    const clickedInput = e.target instanceof HTMLInputElement && e.target === input;
    let selectedText = "";
    let inputStart = 0;
    let inputEnd = 0;
    if (clickedInput) {
      inputStart = input?.selectionStart ?? 0;
      inputEnd = input?.selectionEnd ?? inputStart;
      if (inputEnd > inputStart) selectedText = inputLine.slice(inputStart, inputEnd);
    }
    if (!selectedText) {
      const sel = window.getSelection();
      if (sel && sel.toString() && sel.anchorNode && consoleBoxRef.current?.contains(sel.anchorNode)) {
        selectedText = sel.toString();
      }
    }
    setContextMenu({
      x: Math.max(8, Math.min(e.clientX, window.innerWidth - 188)),
      y: Math.max(8, Math.min(e.clientY, window.innerHeight - 198)),
      selectedText,
      inputStart,
      inputEnd,
    });
  };

  const selectAllConsoleOutput = () => {
    setContextMenu(null);
    const pre = outputRef.current;
    if (!pre || !consoleText) {
      setConsoleNotice("No console output to select.");
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(pre);
    const selection = window.getSelection();
    if (!selection) return;
    selection.removeAllRanges();
    selection.addRange(range);
    setConsoleNotice("Selected all console output.");
  };

  const clearConsoleOutput = () => {
    setContextMenu(null);
    setConsoleText("");
    setConsoleNotice(null);
    followConsoleRef.current = true;
    setShowJumpToLatest(false);
  };

  useEffect(() => {
    if (!contextMenu) return;
    const closeOnPointer = (e: PointerEvent) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      setContextMenu(null);
    };
    const closeOnKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    const closeOnViewportChange = () => setContextMenu(null);
    window.addEventListener("pointerdown", closeOnPointer);
    window.addEventListener("keydown", closeOnKey);
    window.addEventListener("resize", closeOnViewportChange);
    window.addEventListener("scroll", closeOnViewportChange, true);
    return () => {
      window.removeEventListener("pointerdown", closeOnPointer);
      window.removeEventListener("keydown", closeOnKey);
      window.removeEventListener("resize", closeOnViewportChange);
      window.removeEventListener("scroll", closeOnViewportChange, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    const pos = pendingCaretRef.current;
    if (pos === null) return;
    pendingCaretRef.current = null;
    const el = termInputRef.current;
    if (!el) return;
    el.focus();
    const clamped = Math.min(pos, el.value.length);
    el.setSelectionRange(clamped, clamped);
  }, [inputLine]);

  useEffect(() => {
    const el = consoleBoxRef.current;
    if (!el) return;
    if (followConsoleRef.current) {
      el.scrollTop = el.scrollHeight;
      setShowJumpToLatest(false);
    } else if (el.scrollHeight > el.clientHeight + 1) {
      setShowJumpToLatest(true);
    }
  }, [consoleText, prompt, inputLine, sendNote, consoleError]);

  const handleCreate = async () => {
    setCreateMessage(null);
    setCreateError(null);
    if (targetPartition === "") {
      setCreateError("Select a partition first. Create one in Tenants & Partitions if none exists.");
      return;
    }
    const idx = parseInt(indexInput, 10);
    if (!Number.isFinite(idx) || idx < 1) {
      setCreateError("Index must be a positive integer.");
      return;
    }
    const pid = Number(targetPartition);
    setCreating(true);
    try {
      const r = await authFetch(`/api/partition/${pid}/env`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ index: idx }),
      });
      const j: EnvActionResponse = await readBody(r);
      if (r.status === 404) {
        setApiMissing(true);
        setCreateError("Environment API not found on this node (HTTP 404).");
        return;
      }
      if (!r.ok || !okStr(j.ok)) {
        setCreateError(j.error || `Launch failed (HTTP ${r.status})`);
        return;
      }
      setCreateMessage(`Created environment env_id ${j.env_id} in partition ${j.partition} (index ${idx}).`);
      await refresh();
    } catch (e: any) {
      setCreateError(e?.message || String(e));
    } finally {
      setCreating(false);
    }
  };

  const handleDestroy = async (partition: number, env: EnvRow) => {
    if (!window.confirm(`Destroy environment ${env.env_id} in partition ${partition}? Its processes are killed and its frames are returned.`)) return;
    setDestroyingId(env.env_id);
    setCreateMessage(null);
    setCreateError(null);
    try {
      const r = await authFetch(`/api/partition/${partition}/env/destroy`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ env_id: env.env_id }),
      });
      const j: EnvActionResponse = await readBody(r);
      if (!r.ok || !okStr(j.ok)) {
        setCreateError(j.error || `Destroy failed (HTTP ${r.status})`);
        return;
      }
      if (attached && attached.partition === partition && attached.env.env_id === env.env_id) {
        setAttached(null);
      }
      // Destroy is asynchronous: the kernel's environment manager tears the
      // environment down after the POST returns, so the list can still show
      // it for a few seconds (seen on nodes 2 and 3). Poll the list until the
      // environment is gone, with a bounded wait so a stuck teardown cannot
      // spin forever.
      const stillListed = (envs: Record<number, EnvRow[]>) =>
        (envs[partition] || []).some(e => e.env_id === env.env_id);
      const failRefresh = (message: string) => {
        setCreateError(
          `Destroy of environment ${env.env_id} was accepted, but the environment list could not be refreshed: ${message}`,
        );
      };
      let result = await refresh();
      if (!result.ok) {
        failRefresh(result.message);
        return;
      }
      const deadline = Date.now() + DESTROY_WAIT_TIMEOUT_MS;
      while (stillListed(result.envs) && Date.now() < deadline) {
        await new Promise(resolve => window.setTimeout(resolve, DESTROY_POLL_INTERVAL_MS));
        result = await refresh();
        if (!result.ok) {
          failRefresh(result.message);
          return;
        }
      }
      if (!stillListed(result.envs)) {
        setCreateMessage(`Destroyed environment ${env.env_id} in partition ${partition}.`);
      } else {
        setCreateError(
          `Destroy of environment ${env.env_id} was accepted, but the environment is still listed after ${DESTROY_WAIT_TIMEOUT_MS / 1000}s. Refresh to check again.`,
        );
      }
    } catch (e: any) {
      setCreateError(e?.message || String(e));
    } finally {
      setDestroyingId(null);
    }
  };

  const attachConsole = (partition: number, env: EnvRow) => {
    setAttached({ partition, env });
    setConsoleText("");
    setConsoleError(null);
    setSendNote(null);
    setInputLine("");
    setPrompt(DEFAULT_PROMPT);
    promptRef.current = DEFAULT_PROMPT;
    setHistoryIndex(null);
    followConsoleRef.current = true;
    setShowJumpToLatest(false);
    setConsoleNotice(null);
    setContextMenu(null);
    window.setTimeout(() => termInputRef.current?.focus(), 0);
  };

  const handleSend = async (raw: string = inputLine) => {
    if (!attached || raw === "") return;
    setSending(true);
    setSendNote(null);
    setConsoleNotice(null);
    setContextMenu(null);
    try {
      const r = await authFetch(
        `/api/partition/${attached.partition}/env/${attached.env.env_id}/console`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ input: raw }),
        },
      );
      const j: ConsoleWriteResponse = await readBody(r);
      if (!r.ok || !okStr(j.ok)) {
        setConsoleError(j.error || `Console write failed (HTTP ${r.status})`);
        return;
      }
      if (j.queued === 0) {
        setSendNote("Not queued: the environment has not drained the previous line yet. Wait a moment and press Enter again.");
      } else {
        setConsoleError(null);
        followConsoleRef.current = true;
        setShowJumpToLatest(false);
        setConsoleText(prev => (prev + promptRef.current + raw + "\n").slice(-200000));
        setHistory(prev => [raw, ...prev.filter(h => h !== raw)].slice(0, 200));
        setHistoryIndex(null);
        setInputLine("");
        if (/^\s*exit(\s+-?\d+)?\s*$/.test(raw)) {
          // `exit` ends the environment's shell; leave the console view.
          window.setTimeout(() => {
            refresh();
            setAttached(null);
          }, 400);
        } else {
          window.setTimeout(() => drainConsole(attached.partition, attached.env.env_id), 300);
        }
      }
    } catch (e: any) {
      setConsoleError(e?.message || String(e));
    } finally {
      setSending(false);
      // Keep the caret in the console input after every command.
      termInputRef.current?.focus();
    }
  };

  const handleTerminalKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (!sending) handleSend(inputLine);
      return;
    }
    if (e.key === "ArrowUp") {
      if (history.length === 0) return;
      e.preventDefault();
      const next = historyIndex === null ? 0 : Math.min(historyIndex + 1, history.length - 1);
      setHistoryIndex(next);
      setInputLine(history[next]);
      return;
    }
    if (e.key === "ArrowDown") {
      if (historyIndex === null) return;
      e.preventDefault();
      const next = historyIndex - 1;
      if (next < 0) { setHistoryIndex(null); setInputLine(""); }
      else { setHistoryIndex(next); setInputLine(history[next]); }
    }
  };

  const partitionName = (id: number) => {
    const p = partitions.find(x => x.id === id);
    return p ? p.name : "?";
  };

  const livePartitions = partitions.filter(p => (envsByPart[p.id] || []).length > 0);
  const totalEnvCount = livePartitions.reduce((n, p) => n + (envsByPart[p.id] || []).length, 0);

  return (
    <div className="p-6 space-y-8 font-mono">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <TerminalSquare className="w-5 h-5 text-cyan-400" />
          <h2 className="text-sm font-bold tracking-widest uppercase text-white">POSIX Environments</h2>
        </div>
        <button onClick={refresh} disabled={loading}
          className="flex items-center gap-2 text-[10px] uppercase tracking-wider text-white/50 hover:text-white border border-white/15 px-3 py-1.5 hover:bg-white/5 disabled:opacity-40">
          <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          {loading ? "Loading" : "Refresh"}
        </button>
      </div>

      <p className="text-[11px] text-white/45 leading-relaxed max-w-3xl">
        Launch a Linux-personality POSIX environment in a partition. Each environment is a
        POSIX sidecar pair (<span className="text-white/65">aerosls.posix.&lt;index&gt;</span> and{" "}
        <span className="text-white/65">drv.ramdisk.&lt;index&gt;</span>) with its own terminal console.
        Creating one asks init's environment manager to place it inside the target partition.
      </p>

      {fetchError && (
        <div className="border border-red-400/30 bg-red-400/5 px-4 py-3 flex items-start gap-2.5 text-[11px] text-red-300">
          <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
          <div>
            <div className="font-bold uppercase tracking-wider">Could not load partitions and environments</div>
            <div className="text-red-200/70 break-words">{fetchError}</div>
          </div>
        </div>
      )}

      {apiMissing && (
        <div className="border border-amber-400/30 bg-amber-400/5 px-4 py-3 flex items-start gap-2.5 text-[11px] text-amber-200">
          <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
          <div>
            <div className="font-bold uppercase tracking-wider">Environment API not found on this node</div>
            <div className="text-amber-100/70 leading-relaxed">
              GET /api/partition/&#123;id&#125;/env returned HTTP 404. This UI is present, but the
              running kernel does not serve the POSIX environment routes. Deploy a kernel built
              from the newer code with the environment API to enable launch.
            </div>
          </div>
        </div>
      )}

      {/* Launch panel */}
      <div className="border border-cyan-400/25 bg-[#0F1219] p-5 space-y-4">
        <div className="flex items-center gap-2 text-xs font-bold text-white uppercase tracking-wider">
          <Plus className="w-3.5 h-3.5 text-cyan-400" />
          Launch POSIX Environment
        </div>
        <div className="grid grid-cols-1 md:grid-cols-[1fr_180px_auto] gap-4 items-end">
          <div>
            <label className="text-[10px] text-white/40 uppercase tracking-wider block mb-1">Target partition</label>
            <select value={targetPartition} onChange={e => setTargetPartition(e.target.value)}
              className="w-full bg-[#0B0E14] border border-white/20 text-white text-xs px-3 py-2 focus:border-cyan-400/50 outline-none font-mono">
              {partitions.length === 0 && <option value="">No partitions available</option>}
              {partitions.map(p => (
                <option key={p.id} value={String(p.id)}>
                  {p.id} — {p.name}{p.id === 0 ? " (system)" : ""}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-[10px] text-white/40 uppercase tracking-wider block mb-1">Index in partition</label>
            <input value={indexInput} onChange={e => setIndexInput(e.target.value)}
              onKeyDown={e => e.key === "Enter" && handleCreate()}
              type="number" min="1"
              className="w-full bg-transparent border border-white/20 text-white text-xs px-3 py-2 focus:border-cyan-400/50 outline-none font-mono" />
          </div>
          <button onClick={handleCreate} disabled={creating || apiMissing || targetPartition === ""}
            className="flex items-center justify-center gap-2 bg-cyan-400 text-[#0B0E14] text-xs font-bold px-5 py-2 hover:bg-cyan-300 transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
            {creating ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            {creating ? "Launching…" : "Launch environment"}
          </button>
        </div>
        {(createMessage || createError) && (
          <div className={`text-[11px] ${createError ? "text-red-400" : "text-emerald-400"}`}>
            {createError || createMessage}
          </div>
        )}
        <div className="text-[10px] text-white/30 leading-relaxed">
          POST /api/partition/&#123;id&#125;/env with body &#123;"index": N&#125;. A create takes a moment
          while the kernel round-trips to init and the environment boots.
        </div>
      </div>

      {/* Live environments */}
      <div className="space-y-4">
        <div className="flex items-center justify-between border-b border-white/10 pb-2">
          <span className="text-xs font-bold tracking-widest uppercase text-white/60">
            Live Environments {totalEnvCount > 0 ? `(${totalEnvCount})` : ""}
          </span>
        </div>

        {!loading && !fetchError && !apiMissing && totalEnvCount === 0 && (
          <div className="text-[11px] text-white/35 border border-white/5 bg-[#0F1219] px-4 py-6 text-center">
            No live POSIX environments. Launch one above.
          </div>
        )}

        {livePartitions.map(p => (
          <div key={p.id} className="border border-white/10 bg-[#0F1219]">
            <div className="px-4 py-2.5 border-b border-white/10 flex items-center justify-between">
              <span className="text-[11px] text-white/70">
                Partition <span className="text-cyan-300">{p.id}</span> · {p.name}
              </span>
              <span className="text-[10px] text-white/30">
                {(envsByPart[p.id] || []).length} environment(s)
              </span>
            </div>
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-white/30 text-[9px] uppercase tracking-wider border-b border-white/5">
                  <th className="text-left px-4 py-2 font-normal">Env ID</th>
                  <th className="text-left px-4 py-2 font-normal">Index</th>
                  <th className="text-left px-4 py-2 font-normal">POSIX PID</th>
                  <th className="text-left px-4 py-2 font-normal">Checkpointed</th>
                  <th className="text-left px-4 py-2 font-normal">Dropped</th>
                  <th className="text-right px-4 py-2 font-normal">Actions</th>
                </tr>
              </thead>
              <tbody>
                {(envsByPart[p.id] || []).map(env => {
                  const isAttached = !!attached && attached.partition === p.id && attached.env.env_id === env.env_id;
                  const noManagerId = env.env_id === 0;
                  return (
                    <tr key={`${p.id}-${env.env_id}-${env.index}`}
                      className={`border-b border-white/5 ${isAttached ? "bg-cyan-400/5" : ""}`}>
                      <td className="px-4 py-2.5 text-white/80">{env.env_id}{noManagerId ? " (boot)" : ""}</td>
                      <td className="px-4 py-2.5 text-white/60">{env.index}</td>
                      <td className="px-4 py-2.5 text-white/60">{env.posix_pid}</td>
                      <td className="px-4 py-2.5 text-white/50">{env.checkpointed === "true" ? "yes" : "no"}</td>
                      <td className="px-4 py-2.5 text-white/40">{env.dropped}</td>
                      <td className="px-4 py-2.5">
                        <div className="flex items-center justify-end gap-3">
                          <button onClick={() => attachConsole(p.id, env)} disabled={noManagerId}
                            title={noManagerId ? "Console has no manager env_id and is not addressable" : "Attach console"}
                            className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-cyan-400/80 hover:text-cyan-300 disabled:text-white/20 disabled:cursor-not-allowed">
                            <Play className="w-3 h-3" /> {isAttached ? "Attached" : "Console"}
                          </button>
                          <button onClick={() => handleDestroy(p.id, env)} disabled={noManagerId || destroyingId === env.env_id}
                            title={noManagerId ? "Cannot destroy without a manager env_id" : "Destroy environment"}
                            className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-red-400/70 hover:text-red-400 disabled:text-white/20 disabled:cursor-not-allowed">
                            <Trash2 className="w-3 h-3" /> {destroyingId === env.env_id ? "Destroying…" : "Destroy"}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}
      </div>

      {/* Console */}
      {attached && (
        <div
          className="border border-cyan-400/25 bg-[#0F1219] p-5 space-y-3"
          onKeyDown={handleConsoleKeyDown}
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-bold text-white uppercase tracking-wider">
              <TerminalSquare className="w-3.5 h-3.5 text-cyan-400" />
              Console · partition {attached.partition} ({partitionName(attached.partition)}) · env {attached.env.env_id} · index {attached.env.index} · PID {attached.env.posix_pid}
            </div>
            <button onClick={() => setAttached(null)}
              className="text-[10px] uppercase tracking-wider text-white/40 hover:text-white border border-white/15 px-2.5 py-1 hover:bg-white/5">
              Detach
            </button>
          </div>
          <div className="relative" onContextMenu={handleConsoleContextMenu}>
          <div ref={consoleBoxRef}
            onScroll={handleConsoleScroll}
            onClick={() => {
              if (window.getSelection()?.toString()) return;
              termInputRef.current?.focus();
            }}
            className="bg-[#0B0E14] border border-white/5 p-3 h-72 overflow-y-auto scrollbar-thin text-[11px] leading-relaxed text-cyan-100/90 font-mono cursor-text">
            <pre ref={outputRef} tabIndex={0} className="m-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed outline-none select-text">
              {consoleText || <span className="text-white/30">No output yet. Type a command at the prompt (for example: ls).</span>}
            </pre>
            <div className="flex items-start">
              <span className="text-cyan-400 whitespace-pre shrink-0 select-none">{prompt}</span>
              <input ref={termInputRef} value={inputLine}
                onChange={e => setInputLine(e.target.value)}
                onKeyDown={handleTerminalKeyDown}
                onPaste={handleInputPaste}
                readOnly={sending}
                spellCheck={false} autoComplete="off" autoCapitalize="off" autoCorrect="off"
                aria-label="Environment console input"
                className="flex-1 min-w-0 bg-transparent border-0 p-0 m-0 text-cyan-100 font-mono text-[11px] leading-relaxed outline-none caret-cyan-300" />
            </div>
            {consoleError && (
              <div className="text-[11px] text-red-400 flex items-start gap-2 mt-1">
                <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" /> {consoleError}
              </div>
            )}
            {sendNote && (
              <div className="text-[11px] text-amber-300 mt-1">{sendNote}</div>
            )}
          </div>
          {showJumpToLatest && (
            <button
              type="button"
              onClick={jumpConsoleToBottom}
              className="absolute bottom-3 right-4 z-10 flex items-center gap-1 border border-cyan-400/40 bg-[#0F1219] px-2.5 py-1 text-[10px] font-mono text-cyan-300 shadow-lg hover:bg-cyan-400/10"
            >
              Jump to latest ↓
            </button>
          )}
          {contextMenu && (
            <div
              ref={menuRef}
              role="menu"
              style={{ left: contextMenu.x, top: contextMenu.y }}
              className="fixed z-50 min-w-[170px] border border-cyan-400/30 bg-[#0F1219] p-1 text-[10px] font-mono text-white shadow-xl"
            >
              <button
                type="button"
                role="menuitem"
                disabled={!contextMenu.selectedText}
                onClick={() => void handleCopySelection(contextMenu.selectedText)}
                className="w-full text-left px-2.5 py-1.5 hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed"
              >
                Copy
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={contextMenu.inputEnd <= contextMenu.inputStart}
                onClick={() => void handleCutSelection({ start: contextMenu.inputStart, end: contextMenu.inputEnd })}
                className="w-full text-left px-2.5 py-1.5 hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed"
              >
                Cut
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => void handlePasteFromClipboard()}
                className="w-full text-left px-2.5 py-1.5 hover:bg-white/10"
              >
                Paste
              </button>
              <div className="my-1 border-t border-white/10" />
              <button
                type="button"
                role="menuitem"
                disabled={!consoleText}
                onClick={selectAllConsoleOutput}
                className="w-full text-left px-2.5 py-1.5 hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed"
              >
                Select all
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!consoleText}
                onClick={clearConsoleOutput}
                className="w-full text-left px-2.5 py-1.5 hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed"
              >
                Clear console
              </button>
            </div>
          )}
          </div>
          {consoleNotice && (
            <div className="text-[10px] text-cyan-300/80">{consoleNotice}</div>
          )}
          <div className="flex items-center justify-between text-[10px] text-white/30 leading-relaxed">
            <span>
              Type directly in the terminal. Enter sends the line. Up/Down recalls history.
              Right-click for Copy, Cut, Paste, Select all, or Clear console. Ctrl/Cmd+C, X, V work too.
              Output is polled every 1.5 s and shows only new bytes.
            </span>
            <span>{sending ? "Sending…" : "ready"}</span>
          </div>
        </div>
      )}
    </div>
  );
}
