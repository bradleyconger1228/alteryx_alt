import React, { useState, useRef, useCallback, useEffect } from "react";
import { Upload, Filter, GitMerge, Download, Play, Sparkles, Trash2, X, FileText, AlertCircle, Check, Sigma } from "lucide-react";

// Arquero is available in artifacts for dplyr-style data ops
// We'll load it dynamically from a CDN since it's not in the standard import list
// Actually — we'll use vanilla JS for the MVP so nothing external is needed.
// For CSV parsing, Papaparse IS available via import.
import Papa from "papaparse";
import * as XLSX from "xlsx";

// ============================================================
// DATA ENGINE — operates on arrays of plain objects ("tables")
// ============================================================
const engine = {
  filter: (table, config) => {
    if (!table || !config?.column || !config?.op) return table;
    const { column, op, value } = config;
    const num = parseFloat(value);
    return table.filter((row) => {
      const cell = row[column];
      switch (op) {
        case "==": return String(cell) === String(value);
        case "!=": return String(cell) !== String(value);
        case ">": return parseFloat(cell) > num;
        case "<": return parseFloat(cell) < num;
        case ">=": return parseFloat(cell) >= num;
        case "<=": return parseFloat(cell) <= num;
        case "contains": return String(cell ?? "").toLowerCase().includes(String(value).toLowerCase());
        case "not_null": return cell !== null && cell !== undefined && cell !== "";
        default: return true;
      }
    });
  },
  join: (left, right, config) => {
    if (!left || !right || !config?.leftKey || !config?.rightKey) return left || [];
    const { leftKey, rightKey, type = "inner" } = config;
    const rightIndex = new Map();
    right.forEach((r) => {
      const k = String(r[rightKey]);
      if (!rightIndex.has(k)) rightIndex.set(k, []);
      rightIndex.get(k).push(r);
    });
    const out = [];
    left.forEach((l) => {
      const k = String(l[leftKey]);
      const matches = rightIndex.get(k);
      if (matches) {
        matches.forEach((r) => out.push({ ...l, ...r }));
      } else if (type === "left") {
        out.push({ ...l });
      }
    });
    return out;
  },
  aggregate: (table, config) => {
    if (!table || !config?.func) return table;
    const { func, column, groupBy, alias = `${func.toLowerCase()}_${column || "count"}` } = config;
    const compute = (rows) => {
      if (func === "COUNT") return rows.length;
      const vals = rows.map((r) => parseFloat(r[column])).filter((v) => !isNaN(v));
      switch (func) {
        case "SUM": return vals.reduce((a, b) => a + b, 0);
        case "AVG": return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
        case "MIN": return vals.length ? Math.min(...vals) : null;
        case "MAX": return vals.length ? Math.max(...vals) : null;
        default: return null;
      }
    };
    if (groupBy) {
      const groups = new Map();
      table.forEach((row) => {
        const key = String(row[groupBy] ?? "");
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
      });
      return Array.from(groups.entries()).map(([key, rows]) => ({ [groupBy]: key, [alias]: compute(rows) }));
    }
    return [{ [alias]: compute(table) }];
  },
};

// ============================================================
// GRAPH EXECUTION — topological sort + run each node
// ============================================================
function executeGraph(nodes, edges) {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map(nodes.map((n) => [n.id, []]));
  const outgoing = new Map(nodes.map((n) => [n.id, []]));
  edges.forEach((e) => {
    incoming.get(e.target)?.push(e);
    outgoing.get(e.source)?.push(e);
  });

  // Kahn's algorithm
  const indegree = new Map(nodes.map((n) => [n.id, incoming.get(n.id).length]));
  const queue = nodes.filter((n) => indegree.get(n.id) === 0).map((n) => n.id);
  const order = [];
  while (queue.length) {
    const id = queue.shift();
    order.push(id);
    outgoing.get(id).forEach((e) => {
      indegree.set(e.target, indegree.get(e.target) - 1);
      if (indegree.get(e.target) === 0) queue.push(e.target);
    });
  }

  const results = new Map();
  const errors = new Map();

  for (const id of order) {
    const node = nodeMap.get(id);
    const inputs = incoming.get(id).map((e) => ({
      data: results.get(e.source),
      handle: e.targetHandle,
    }));

    try {
      if (node.type === "input") {
        results.set(id, node.data?.table ?? null);
      } else if (node.type === "filter") {
        const src = inputs[0]?.data;
        results.set(id, engine.filter(src, node.data?.config));
      } else if (node.type === "join") {
        const left = inputs.find((i) => i.handle === "left")?.data ?? inputs[0]?.data;
        const right = inputs.find((i) => i.handle === "right")?.data ?? inputs[1]?.data;
        results.set(id, engine.join(left, right, node.data?.config));
      } else if (node.type === "aggregate") {
        const src = inputs[0]?.data;
        results.set(id, engine.aggregate(src, node.data?.config));
      } else if (node.type === "output") {
        results.set(id, inputs[0]?.data);
      }
    } catch (err) {
      errors.set(id, err.message);
      results.set(id, null);
    }
  }

  return { results, errors };
}

// ============================================================
// MAIN COMPONENT
// ============================================================
export default function FlowApp() {
  const [nodes, setNodes] = useState([]);
  const [edges, setEdges] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [results, setResults] = useState(new Map());
  const [errors, setErrors] = useState(new Map());
  const [previewNodeId, setPreviewNodeId] = useState(null);
  const [llmOpen, setLlmOpen] = useState(true);
  const [llmMessages, setLlmMessages] = useState([
    { role: "system", text: "Describe what you want to do. I'll build the nodes.\n\nTry: \"Load a CSV and filter where region is East.\"" },
  ]);
  const [llmInput, setLlmInput] = useState("");
  const [llmBusy, setLlmBusy] = useState(false);
  const canvasRef = useRef(null);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragState, setDragState] = useState(null);
  const [connectState, setConnectState] = useState(null); // { fromNode, fromHandle, mouse }
  const fileInputRef = useRef(null);
  const [uploadTargetNode, setUploadTargetNode] = useState(null);

  const selectedNode = nodes.find((n) => n.id === selectedId);

  // ---------------- NODE OPS ----------------
  const addNode = useCallback((type, position) => {
    const id = `n${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const newNode = {
      id,
      type,
      position: position ?? { x: 160 + nodes.length * 40, y: 120 + nodes.length * 40 },
      data: defaultData(type),
    };
    setNodes((ns) => [...ns, newNode]);
    return id;
  }, [nodes.length]);

  const updateNode = (id, patch) => {
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, ...patch, data: { ...n.data, ...(patch.data || {}) } } : n)));
  };

  const deleteNode = (id) => {
    setNodes((ns) => ns.filter((n) => n.id !== id));
    setEdges((es) => es.filter((e) => e.source !== id && e.target !== id));
    if (selectedId === id) setSelectedId(null);
  };

  // ---------------- FILE UPLOAD ----------------
  const handleFileSelect = async (e) => {
    const file = e.target.files?.[0];
    if (!file || !uploadTargetNode) return;
    const name = file.name.toLowerCase();
    try {
      let table;
      if (name.endsWith(".csv") || name.endsWith(".tsv")) {
        const text = await file.text();
        const parsed = Papa.parse(text, { header: true, dynamicTyping: true, skipEmptyLines: true });
        table = parsed.data;
      } else if (name.endsWith(".xlsx") || name.endsWith(".xls")) {
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: "array" });
        const firstSheet = wb.Sheets[wb.SheetNames[0]];
        table = XLSX.utils.sheet_to_json(firstSheet);
      } else {
        alert("Unsupported file type. Use CSV, TSV, or XLSX.");
        return;
      }
      updateNode(uploadTargetNode, { data: { fileName: file.name, table, rowCount: table.length, columns: table.length ? Object.keys(table[0]) : [] } });
    } catch (err) {
      alert("Failed to read file: " + err.message);
    }
    e.target.value = "";
    setUploadTargetNode(null);
  };

  // ---------------- DRAG NODES ----------------
  const onNodeMouseDown = (e, id) => {
    if (e.target.closest("[data-handle]") || e.target.closest("button") || e.target.closest("input") || e.target.closest("select")) return;
    e.stopPropagation();
    setSelectedId(id);
    const node = nodes.find((n) => n.id === id);
    setDragState({ id, offsetX: e.clientX - node.position.x, offsetY: e.clientY - node.position.y });
  };

  const onCanvasMouseMove = (e) => {
    if (dragState) {
      const x = e.clientX - dragState.offsetX;
      const y = e.clientY - dragState.offsetY;
      updateNode(dragState.id, { position: { x, y } });
    }
    if (connectState) {
      setConnectState((s) => ({ ...s, mouse: { x: e.clientX, y: e.clientY } }));
    }
  };

  const onCanvasMouseUp = () => {
    setDragState(null);
    setConnectState(null);
  };

  // ---------------- CONNECT HANDLES ----------------
  const onHandleMouseDown = (e, nodeId, handle, kind) => {
    e.stopPropagation();
    if (kind === "source") {
      setConnectState({
        fromNode: nodeId,
        fromHandle: handle,
        mouse: { x: e.clientX, y: e.clientY },
      });
    }
  };

  const onHandleMouseUp = (e, nodeId, handle, kind) => {
    e.stopPropagation();
    if (kind === "target" && connectState) {
      const edgeId = `e${Date.now()}`;
      setEdges((es) => {
        // prevent duplicate edges into the same target handle
        const filtered = es.filter((ed) => !(ed.target === nodeId && ed.targetHandle === handle));
        return [...filtered, { id: edgeId, source: connectState.fromNode, sourceHandle: connectState.fromHandle, target: nodeId, targetHandle: handle }];
      });
      setConnectState(null);
    }
  };

  // ---------------- RUN ----------------
  const run = () => {
    const { results: r, errors: e } = executeGraph(nodes, edges);
    setResults(r);
    setErrors(e);
  };

  // ---------------- LLM ----------------
  const callLLM = async () => {
    if (!llmInput.trim() || llmBusy) return;
    const userMsg = llmInput.trim();
    setLlmInput("");
    setLlmMessages((m) => [...m, { role: "user", text: userMsg }]);
    setLlmBusy(true);

    // Give the LLM the current graph + available columns so it can reference real data
    const graphSummary = {
      nodes: nodes.map((n) => ({
        id: n.id,
        type: n.type,
        fileName: n.data?.fileName,
        columns: n.data?.columns,
        config: n.data?.config,
      })),
      edges: edges.map((e) => ({ source: e.source, target: e.target, targetHandle: e.targetHandle })),
    };

    const systemPrompt = `You are a data pipeline assistant. The user is building a node-based data workflow.

Available node types:
- "input": loads a CSV/Excel file. User must upload manually. Has output.
- "filter": { column, op, value }. ops: ==, !=, >, <, >=, <=, contains, not_null. Takes 1 input, 1 output.
- "join": { leftKey, rightKey, type }. type: "inner" or "left". Takes 2 inputs (handles: "left", "right"), 1 output.
- "aggregate": { func, column, groupBy, alias }. func: SUM|COUNT|AVG|MIN|MAX. groupBy is optional column name for GROUP BY. alias is the output column name. Takes 1 input, 1 output.
- "output": exports the final table. Takes 1 input.

Current graph:
${JSON.stringify(graphSummary, null, 2)}

Respond ONLY with a JSON object (no markdown, no prose) of this shape:
{
  "explanation": "<one short sentence for the user>",
  "actions": [
    { "op": "add_node", "type": "input" | "filter" | "join" | "output", "tempId": "<string>", "config": {...} },
    { "op": "update_node", "id": "<existing node id or tempId>", "config": {...} },
    { "op": "connect", "source": "<id or tempId>", "target": "<id or tempId>", "targetHandle": "in" | "left" | "right" }
  ]
}

For filter nodes put config under "config": { "column": "...", "op": "...", "value": "..." }.
For join nodes put config under "config": { "leftKey": "...", "rightKey": "...", "type": "inner" }.
For aggregate nodes put config under "config": { "func": "SUM", "column": "...", "groupBy": "", "alias": "total_value_usd" }.
Use tempIds like "t1", "t2" to reference nodes you're adding in this same response.
Default targetHandle is "in" for filter/output. For join, use "left" or "right".
If the user asks to "load a csv" or similar, just add an input node — they will upload manually.`;

    try {
      const resp = await fetch("http://localhost:3001/api/claude", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 1000,
          system: systemPrompt,
          messages: [{ role: "user", content: userMsg }],
        }),
      });
      const data = await resp.json();
      if (!resp.ok || data.error) {
        const msg = data.error?.message ?? JSON.stringify(data.error ?? data);
        setLlmMessages((m) => [...m, { role: "assistant", text: "API error: " + msg }]);
        setLlmBusy(false);
        return;
      }
      const text = data.content?.find((c) => c.type === "text")?.text ?? "";
      // Extract JSON from anywhere in the response (handles prose wrapping)
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      let plan;
      try {
        plan = JSON.parse(jsonMatch?.[0] ?? text);
      } catch {
        console.error("Raw LLM response:", text);
        setLlmMessages((m) => [...m, { role: "assistant", text: "Couldn't parse response. Raw: " + text.slice(0, 200) }]);
        setLlmBusy(false);
        return;
      }

      // Apply the plan
      const tempIdMap = new Map();
      const newNodes = [...nodes];
      const newEdges = [...edges];

      for (const action of plan.actions || []) {
        if (action.op === "add_node") {
          const id = `n${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          if (action.tempId) tempIdMap.set(action.tempId, id);
          const position = { x: 160 + newNodes.length * 180, y: 140 + (newNodes.length % 3) * 120 };
          newNodes.push({
            id,
            type: action.type,
            position,
            data: { ...defaultData(action.type), ...(action.config ? { config: action.config } : {}) },
          });
        } else if (action.op === "update_node") {
          const targetId = tempIdMap.get(action.id) || action.id;
          const idx = newNodes.findIndex((n) => n.id === targetId);
          if (idx >= 0) {
            newNodes[idx] = { ...newNodes[idx], data: { ...newNodes[idx].data, config: action.config } };
          }
        } else if (action.op === "connect") {
          const source = tempIdMap.get(action.source) || action.source;
          const target = tempIdMap.get(action.target) || action.target;
          newEdges.push({
            id: `e${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            source,
            sourceHandle: "out",
            target,
            targetHandle: action.targetHandle || "in",
          });
        }
      }

      setNodes(newNodes);
      setEdges(newEdges);
      setLlmMessages((m) => [...m, { role: "assistant", text: plan.explanation || "Done." }]);
      // Auto-run so downstream nodes immediately see columns and preview data
      setTimeout(() => {
        const { results: r, errors: e } = executeGraph(newNodes, newEdges);
        setResults(r);
        setErrors(e);
      }, 50);
    } catch (err) {
      setLlmMessages((m) => [...m, { role: "assistant", text: "Error: " + err.message }]);
    }
    setLlmBusy(false);
  };

  // ---------------- PREVIEW ----------------
  const previewData = previewNodeId ? results.get(previewNodeId) : null;
  const previewNode = previewNodeId ? nodes.find((n) => n.id === previewNodeId) : null;

  // ---------------- EXPORT ----------------
  const exportOutput = (nodeId) => {
    const data = results.get(nodeId);
    if (!data || !data.length) {
      alert("No data to export. Hit Run first.");
      return;
    }
    const csv = Papa.unparse(data);
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "output.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="relative w-full h-screen overflow-hidden select-none"
      style={{
        background: "#0b0d10",
        color: "#e8eaed",
        fontFamily: "'IBM Plex Sans', -apple-system, system-ui, sans-serif",
      }}
      onMouseMove={onCanvasMouseMove}
      onMouseUp={onCanvasMouseUp}
    >
      {/* grid texture */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          backgroundImage:
            "radial-gradient(circle, rgba(255,255,255,0.04) 1px, transparent 1px)",
          backgroundSize: "24px 24px",
        }}
      />

      {/* TOP BAR */}
      <div className="absolute top-0 left-0 right-0 z-30 flex items-center justify-between px-5 py-3 border-b" style={{ borderColor: "#1c2025", background: "rgba(11,13,16,0.85)", backdropFilter: "blur(8px)" }}>
        <div className="flex items-center gap-3">
          <div className="w-7 h-7 rounded flex items-center justify-center" style={{ background: "linear-gradient(135deg, #7de38a, #3ba663)" }}>
            <span style={{ fontFamily: "'JetBrains Mono', monospace", fontWeight: 700, color: "#0b0d10", fontSize: 13 }}>F</span>
          </div>
          <div>
            <div style={{ fontFamily: "'JetBrains Mono', monospace", fontWeight: 600, fontSize: 14, letterSpacing: "-0.01em" }}>flow<span style={{ color: "#7de38a" }}>.</span></div>
            <div style={{ fontSize: 10, color: "#6b7280", letterSpacing: "0.08em", textTransform: "uppercase" }}>visual data pipeline</div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <NodeAddButton icon={<Upload size={13} />} label="Input" onClick={() => addNode("input")} />
          <NodeAddButton icon={<Filter size={13} />} label="Filter" onClick={() => addNode("filter")} />
          <NodeAddButton icon={<GitMerge size={13} />} label="Join" onClick={() => addNode("join")} />
          <NodeAddButton icon={<Sigma size={13} />} label="Aggregate" onClick={() => addNode("aggregate")} />
          <NodeAddButton icon={<Download size={13} />} label="Output" onClick={() => addNode("output")} />
          <div className="w-px h-6 mx-1" style={{ background: "#1c2025" }} />
          <button
            onClick={() => { if (nodes.length && confirm("Clear the canvas?")) { setNodes([]); setEdges([]); setResults(new Map()); setErrors(new Map()); setSelectedId(null); setPreviewNodeId(null); } }}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs transition-all"
            style={{ background: "transparent", border: "1px solid #1c2025", color: "#6b7280", fontFamily: "'JetBrains Mono', monospace" }}
          >
            <Trash2 size={12} /> Clear
          </button>
          <button
            onClick={run}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition-all"
            style={{ background: "#7de38a", color: "#0b0d10", fontFamily: "'JetBrains Mono', monospace" }}
          >
            <Play size={12} fill="currentColor" /> RUN
          </button>
        </div>
      </div>

      {/* CANVAS */}
      <div ref={canvasRef} className="absolute left-0 right-0 bottom-0" style={{ top: 56, cursor: dragState ? "grabbing" : "default" }}>
        {/* edges */}
        <svg className="absolute inset-0 w-full h-full" style={{ zIndex: 1, pointerEvents: "none" }}>
          <defs>
            <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#3a4149" />
            </marker>
          </defs>
          {edges.map((e) => {
            const from = nodeCenter(nodes.find((n) => n.id === e.source), "source", e.sourceHandle);
            const to = nodeCenter(nodes.find((n) => n.id === e.target), "target", e.targetHandle);
            if (!from || !to) return null;
            return <EdgePath key={e.id} from={from} to={to} onClick={() => setEdges((es) => es.filter((x) => x.id !== e.id))} />;
          })}
          {connectState && (
            <EdgePath
              from={nodeCenter(nodes.find((n) => n.id === connectState.fromNode), "source", connectState.fromHandle)}
              to={{ x: connectState.mouse.x, y: connectState.mouse.y - 56 }}
              dashed
            />
          )}
        </svg>

        {/* nodes */}
        {nodes.map((node) => (
          <NodeCard
            key={node.id}
            node={node}
            selected={selectedId === node.id}
            hasError={errors.has(node.id)}
            hasResult={results.has(node.id) && results.get(node.id) != null}
            rowCount={results.get(node.id)?.length}
            onMouseDown={(e) => onNodeMouseDown(e, node.id)}
            onHandleMouseDown={onHandleMouseDown}
            onHandleMouseUp={onHandleMouseUp}
            onDelete={() => deleteNode(node.id)}
            onPreview={() => setPreviewNodeId(node.id)}
            onUpload={() => { setUploadTargetNode(node.id); fileInputRef.current?.click(); }}
            onExport={() => exportOutput(node.id)}
          />
        ))}

        {nodes.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <div className="text-center">
              <div style={{ fontFamily: "'JetBrains Mono', monospace", color: "#3a4149", fontSize: 14, letterSpacing: "0.1em" }}>
                EMPTY CANVAS
              </div>
              <div style={{ color: "#4a5159", fontSize: 12, marginTop: 6 }}>
                Add a node above, or describe what you want in the chat →
              </div>
              <div style={{ color: "#3a4149", fontSize: 10, marginTop: 12, fontFamily: "'JetBrains Mono', monospace" }}>
                tip · drag between green circles to connect · click an edge to delete
              </div>
            </div>
          </div>
        )}
      </div>

      {/* INSPECTOR */}
      {selectedNode && (
        <Inspector node={selectedNode} onUpdate={(patch) => updateNode(selectedNode.id, patch)} onClose={() => setSelectedId(null)} upstreamCols={getUpstreamColumns(selectedNode.id, nodes, edges, results)} />
      )}

      {/* LLM PANEL */}
      <LLMPanel
        open={llmOpen}
        onToggle={() => setLlmOpen(!llmOpen)}
        messages={llmMessages}
        input={llmInput}
        setInput={setLlmInput}
        onSend={callLLM}
        busy={llmBusy}
      />

      {/* DATA PREVIEW */}
      {previewNodeId && (
        <DataPreview
          node={previewNode}
          data={previewData}
          error={errors.get(previewNodeId)}
          onClose={() => setPreviewNodeId(null)}
        />
      )}

      {/* hidden file input */}
      <input ref={fileInputRef} type="file" accept=".csv,.tsv,.xlsx,.xls" className="hidden" onChange={handleFileSelect} />
    </div>
  );
}

// ============================================================
// SUB-COMPONENTS
// ============================================================
function NodeAddButton({ icon, label, onClick }) {
  return (
    <button
      onClick={onClick}
      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs transition-all"
      style={{ background: "#14181d", border: "1px solid #1c2025", color: "#b8bcc1", fontFamily: "'JetBrains Mono', monospace" }}
      onMouseEnter={(e) => (e.currentTarget.style.borderColor = "#2a313a")}
      onMouseLeave={(e) => (e.currentTarget.style.borderColor = "#1c2025")}
    >
      {icon} {label}
    </button>
  );
}

function NodeCard({ node, selected, hasError, hasResult, rowCount, onMouseDown, onHandleMouseDown, onHandleMouseUp, onDelete, onPreview, onUpload, onExport }) {
  const meta = nodeMeta(node.type);
  const isJoin = node.type === "join";
  const borderColor = hasError ? "#e05555" : selected ? "#7de38a" : "#2a313a";

  return (
    <div
      className="absolute rounded-md"
      style={{
        left: node.position.x,
        top: node.position.y,
        width: 200,
        zIndex: selected ? 15 : 10,
        background: "#14181d",
        border: `1px solid ${borderColor}`,
        boxShadow: selected ? "0 0 0 1px rgba(125,227,138,0.2), 0 8px 24px rgba(0,0,0,0.4)" : "0 4px 12px rgba(0,0,0,0.3)",
        cursor: "grab",
      }}
      onMouseDown={onMouseDown}
    >
      {/* header */}
      <div className="flex items-center justify-between px-3 py-2" style={{ borderBottom: "1px solid #1c2025" }}>
        <div className="flex items-center gap-2">
          <div style={{ color: meta.color }}>{meta.icon}</div>
          <span style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 11, fontWeight: 600, color: "#e8eaed", letterSpacing: "0.02em" }}>
            {meta.label.toUpperCase()}
          </span>
        </div>
        <div className="flex items-center gap-1">
          {hasError && <AlertCircle size={12} color="#e05555" />}
          {hasResult && !hasError && <Check size={12} color="#7de38a" />}
          <button onClick={(e) => { e.stopPropagation(); onDelete(); }} style={{ color: "#4a5159" }} onMouseEnter={(e) => e.currentTarget.style.color = "#e05555"} onMouseLeave={(e) => e.currentTarget.style.color = "#4a5159"}>
            <X size={12} />
          </button>
        </div>
      </div>

      {/* body */}
      <div className="px-3 py-2.5" style={{ fontSize: 11, color: "#9ca3af" }}>
        {node.type === "input" && (
          <>
            {node.data?.fileName ? (
              <>
                <div className="flex items-center gap-1.5 mb-1" style={{ color: "#e8eaed" }}>
                  <FileText size={11} />
                  <span style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 10 }}>{node.data.fileName}</span>
                </div>
                <div style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 10, color: "#6b7280" }}>
                  {node.data.rowCount} rows × {node.data.columns?.length} cols
                </div>
              </>
            ) : (
              <button
                onClick={(e) => { e.stopPropagation(); onUpload(); }}
                className="w-full py-1.5 rounded text-xs flex items-center justify-center gap-1.5"
                style={{ background: "#1c2025", color: "#b8bcc1", fontFamily: "'JetBrains Mono', monospace" }}
              >
                <Upload size={11} /> upload file
              </button>
            )}
          </>
        )}
        {node.type === "filter" && (
          <div style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 10 }}>
            {node.data?.config?.column ? (
              <span style={{ color: "#e8eaed" }}>
                {node.data.config.column} <span style={{ color: "#7de38a" }}>{node.data.config.op}</span> {String(node.data.config.value ?? "")}
              </span>
            ) : (
              <span style={{ color: "#6b7280" }}>not configured</span>
            )}
          </div>
        )}
        {node.type === "join" && (
          <div style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 10 }}>
            {node.data?.config?.leftKey ? (
              <span style={{ color: "#e8eaed" }}>
                L.{node.data.config.leftKey} <span style={{ color: "#7de38a" }}>=</span> R.{node.data.config.rightKey}
                <div style={{ color: "#6b7280", marginTop: 2 }}>{node.data.config.type || "inner"} join</div>
              </span>
            ) : (
              <span style={{ color: "#6b7280" }}>not configured</span>
            )}
          </div>
        )}
        {node.type === "aggregate" && (
          <div style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 10 }}>
            {node.data?.config?.func && node.data?.config?.column ? (
              <span style={{ color: "#e8eaed" }}>
                <span style={{ color: "#f0a050" }}>{node.data.config.func}</span>({node.data.config.column})
                {node.data.config.groupBy && <div style={{ color: "#6b7280", marginTop: 2 }}>group by {node.data.config.groupBy}</div>}
              </span>
            ) : (
              <span style={{ color: "#6b7280" }}>not configured</span>
            )}
          </div>
        )}
        {node.type === "output" && (
          <div className="flex flex-col gap-1.5">
            <div style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 10, color: "#6b7280" }}>
              {rowCount != null ? `${rowCount} rows ready` : "awaiting data"}
            </div>
            <button
              onClick={(e) => { e.stopPropagation(); onExport(); }}
              disabled={!hasResult}
              className="w-full py-1 rounded text-xs flex items-center justify-center gap-1"
              style={{ background: hasResult ? "#7de38a" : "#1c2025", color: hasResult ? "#0b0d10" : "#4a5159", fontFamily: "'JetBrains Mono', monospace", fontWeight: 600 }}
            >
              <Download size={10} /> export csv
            </button>
          </div>
        )}

        {/* preview button for any node with results */}
        {hasResult && node.type !== "output" && (
          <button
            onClick={(e) => { e.stopPropagation(); onPreview(); }}
            className="w-full mt-2 py-1 rounded text-xs"
            style={{ background: "#1c2025", color: "#9ca3af", fontFamily: "'JetBrains Mono', monospace", fontSize: 10 }}
          >
            preview {rowCount} rows
          </button>
        )}

        {hasError && (
          <div className="mt-2 px-2 py-1 rounded" style={{ background: "rgba(224,85,85,0.1)", fontSize: 10, color: "#e05555" }}>
            error
          </div>
        )}
      </div>

      {/* handles */}
      {meta.hasInput && !isJoin && (
        <Handle position="left" nodeId={node.id} handleId="in" kind="target" onMouseDown={onHandleMouseDown} onMouseUp={onHandleMouseUp} />
      )}
      {isJoin && (
        <>
          <Handle position="left" top="40%" nodeId={node.id} handleId="left" kind="target" label="L" onMouseDown={onHandleMouseDown} onMouseUp={onHandleMouseUp} />
          <Handle position="left" top="70%" nodeId={node.id} handleId="right" kind="target" label="R" onMouseDown={onHandleMouseDown} onMouseUp={onHandleMouseUp} />
        </>
      )}
      {meta.hasOutput && (
        <Handle position="right" nodeId={node.id} handleId="out" kind="source" onMouseDown={onHandleMouseDown} onMouseUp={onHandleMouseUp} />
      )}
    </div>
  );
}

function Handle({ position, top = "50%", nodeId, handleId, kind, label, onMouseDown, onMouseUp }) {
  const isLeft = position === "left";
  return (
    <div
      data-handle
      onMouseDown={(e) => onMouseDown(e, nodeId, handleId, kind)}
      onMouseUp={(e) => onMouseUp(e, nodeId, handleId, kind)}
      className="absolute rounded-full cursor-crosshair flex items-center justify-center"
      style={{
        [isLeft ? "left" : "right"]: -7,
        top,
        transform: "translateY(-50%)",
        width: 14,
        height: 14,
        background: "#0b0d10",
        border: "2px solid #7de38a",
        zIndex: 20,
      }}
    >
      {label && (
        <span style={{ position: "absolute", [isLeft ? "right" : "left"]: 18, fontSize: 9, color: "#7de38a", fontFamily: "'JetBrains Mono', monospace" }}>
          {label}
        </span>
      )}
    </div>
  );
}

function EdgePath({ from, to, dashed, onClick }) {
  if (!from || !to) return null;
  const dx = Math.abs(to.x - from.x) * 0.5;
  const path = `M ${from.x} ${from.y} C ${from.x + dx} ${from.y}, ${to.x - dx} ${to.y}, ${to.x} ${to.y}`;
  return (
    <g style={{ pointerEvents: onClick ? "auto" : "none" }}>
      {onClick && (
        <path
          d={path}
          fill="none"
          stroke="transparent"
          strokeWidth={14}
          style={{ cursor: "pointer" }}
          onClick={onClick}
        />
      )}
      <path
        d={path}
        fill="none"
        stroke="#3a4149"
        strokeWidth={1.5}
        strokeDasharray={dashed ? "4 4" : "none"}
        markerEnd="url(#arrow)"
        style={{ pointerEvents: "none" }}
      />
    </g>
  );
}

function Inspector({ node, onUpdate, onClose, upstreamCols }) {
  const cfg = node.data?.config || {};
  return (
    <div className="absolute top-14 right-0 bottom-0 w-72 z-20 overflow-y-auto" style={{ background: "#0f1216", borderLeft: "1px solid #1c2025" }}>
      <div className="flex items-center justify-between px-4 py-3" style={{ borderBottom: "1px solid #1c2025" }}>
        <div>
          <div style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 10, color: "#6b7280", letterSpacing: "0.1em", textTransform: "uppercase" }}>Inspector</div>
          <div style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 13, color: "#e8eaed", marginTop: 2 }}>{nodeMeta(node.type).label} Node</div>
        </div>
        <button onClick={onClose} style={{ color: "#6b7280" }}><X size={14} /></button>
      </div>
      <div className="p-4 space-y-3">
        {node.type === "filter" && (
          <>
            <Field label="Column">
              <ColumnSelect value={cfg.column || ""} columns={upstreamCols} onChange={(v) => onUpdate({ data: { config: { ...cfg, column: v } } })} />
            </Field>
            <Field label="Operator">
              <Select value={cfg.op || "=="} onChange={(v) => onUpdate({ data: { config: { ...cfg, op: v } } })} options={["==", "!=", ">", "<", ">=", "<=", "contains", "not_null"]} />
            </Field>
            {cfg.op !== "not_null" && (
              <Field label="Value">
                <Input value={cfg.value ?? ""} onChange={(v) => onUpdate({ data: { config: { ...cfg, value: v } } })} />
              </Field>
            )}
          </>
        )}
        {node.type === "join" && (
          <>
            <Field label="Left Key">
              <Input value={cfg.leftKey || ""} onChange={(v) => onUpdate({ data: { config: { ...cfg, leftKey: v } } })} />
            </Field>
            <Field label="Right Key">
              <Input value={cfg.rightKey || ""} onChange={(v) => onUpdate({ data: { config: { ...cfg, rightKey: v } } })} />
            </Field>
            <Field label="Type">
              <Select value={cfg.type || "inner"} onChange={(v) => onUpdate({ data: { config: { ...cfg, type: v } } })} options={["inner", "left"]} />
            </Field>
          </>
        )}
        {node.type === "aggregate" && (
          <>
            <Field label="Function">
              <Select value={cfg.func || "SUM"} onChange={(v) => onUpdate({ data: { config: { ...cfg, func: v } } })} options={["SUM", "COUNT", "AVG", "MIN", "MAX"]} />
            </Field>
            <Field label="Column">
              <ColumnSelect value={cfg.column || ""} columns={upstreamCols} onChange={(v) => onUpdate({ data: { config: { ...cfg, column: v } } })} />
            </Field>
            <Field label="Group By (optional)">
              <ColumnSelect value={cfg.groupBy || ""} columns={["", ...(upstreamCols || [])]} onChange={(v) => onUpdate({ data: { config: { ...cfg, groupBy: v } } })} />
            </Field>
            <Field label="Output Column Name">
              <Input value={cfg.alias || ""} onChange={(v) => onUpdate({ data: { config: { ...cfg, alias: v } } })} />
            </Field>
          </>
        )}
        {node.type === "input" && node.data?.columns && (
          <div>
            <div style={{ fontSize: 10, color: "#6b7280", fontFamily: "'JetBrains Mono', monospace", letterSpacing: "0.08em", textTransform: "uppercase", marginBottom: 8 }}>Columns</div>
            <div className="flex flex-wrap gap-1">
              {node.data.columns.map((c) => (
                <span key={c} style={{ fontSize: 10, fontFamily: "'JetBrains Mono', monospace", background: "#1c2025", padding: "2px 6px", borderRadius: 3, color: "#b8bcc1" }}>
                  {c}
                </span>
              ))}
            </div>
          </div>
        )}
        {node.type === "output" && (
          <div style={{ fontSize: 11, color: "#6b7280" }}>Connect a node to the input, then hit RUN to populate and export.</div>
        )}
      </div>
    </div>
  );
}

function Field({ label, children }) {
  return (
    <div>
      <div style={{ fontSize: 10, color: "#6b7280", fontFamily: "'JetBrains Mono', monospace", letterSpacing: "0.08em", textTransform: "uppercase", marginBottom: 4 }}>{label}</div>
      {children}
    </div>
  );
}

function Input({ value, onChange }) {
  return (
    <input
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="w-full px-2 py-1.5 rounded text-sm outline-none"
      style={{ background: "#14181d", border: "1px solid #1c2025", color: "#e8eaed", fontFamily: "'JetBrains Mono', monospace", fontSize: 12 }}
    />
  );
}

function Select({ value, onChange, options }) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="w-full px-2 py-1.5 rounded text-sm outline-none"
      style={{ background: "#14181d", border: "1px solid #1c2025", color: "#e8eaed", fontFamily: "'JetBrains Mono', monospace", fontSize: 12 }}
    >
      {options.map((o) => <option key={o} value={o}>{o}</option>)}
    </select>
  );
}

function ColumnSelect({ value, columns, onChange }) {
  if (!columns || columns.length === 0) {
    return <Input value={value} onChange={onChange} />;
  }
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="w-full px-2 py-1.5 rounded text-sm outline-none"
      style={{ background: "#14181d", border: "1px solid #1c2025", color: "#e8eaed", fontFamily: "'JetBrains Mono', monospace", fontSize: 12 }}
    >
      <option value="">-- select --</option>
      {columns.map((c) => <option key={c} value={c}>{c}</option>)}
    </select>
  );
}

function LLMPanel({ open, onToggle, messages, input, setInput, onSend, busy }) {
  return (
    <>
      {!open && (
        <button
          onClick={onToggle}
          className="absolute bottom-5 right-5 z-20 flex items-center gap-2 px-3 py-2 rounded-full"
          style={{ background: "#7de38a", color: "#0b0d10", fontFamily: "'JetBrains Mono', monospace", fontSize: 12, fontWeight: 600, boxShadow: "0 4px 16px rgba(125,227,138,0.3)" }}
        >
          <Sparkles size={13} /> ask
        </button>
      )}
      {open && (
        <div className="absolute bottom-0 right-0 top-14 w-80 z-20 flex flex-col" style={{ background: "#0f1216", borderLeft: "1px solid #1c2025" }}>
          <div className="flex items-center justify-between px-4 py-3" style={{ borderBottom: "1px solid #1c2025" }}>
            <div className="flex items-center gap-2">
              <Sparkles size={12} color="#7de38a" />
              <span style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 11, letterSpacing: "0.08em", textTransform: "uppercase", color: "#b8bcc1" }}>plain english</span>
            </div>
            <button onClick={onToggle} style={{ color: "#6b7280" }}><X size={14} /></button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {messages.map((m, i) => (
              <div key={i} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
                <div
                  className="rounded px-3 py-2 max-w-[85%]"
                  style={{
                    background: m.role === "user" ? "#7de38a" : m.role === "system" ? "transparent" : "#14181d",
                    color: m.role === "user" ? "#0b0d10" : m.role === "system" ? "#6b7280" : "#e8eaed",
                    fontSize: 12,
                    fontFamily: m.role === "system" ? "'JetBrains Mono', monospace" : "inherit",
                    border: m.role === "system" ? "1px dashed #1c2025" : "none",
                    whiteSpace: "pre-wrap",
                  }}
                >
                  {m.text}
                </div>
              </div>
            ))}
            {busy && (
              <div className="flex justify-start">
                <div style={{ background: "#14181d", color: "#6b7280", fontSize: 12 }} className="rounded px-3 py-2">
                  thinking<span className="animate-pulse">...</span>
                </div>
              </div>
            )}
          </div>

          <div className="p-3" style={{ borderTop: "1px solid #1c2025" }}>
            <div className="flex gap-2">
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && !e.shiftKey && (e.preventDefault(), onSend())}
                placeholder="filter where region = East..."
                className="flex-1 px-3 py-2 rounded text-sm outline-none"
                style={{ background: "#14181d", border: "1px solid #1c2025", color: "#e8eaed", fontSize: 12 }}
              />
              <button
                onClick={onSend}
                disabled={busy || !input.trim()}
                className="px-3 rounded text-xs font-medium"
                style={{
                  background: input.trim() && !busy ? "#7de38a" : "#1c2025",
                  color: input.trim() && !busy ? "#0b0d10" : "#4a5159",
                  fontFamily: "'JetBrains Mono', monospace",
                }}
              >
                send
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function DataPreview({ node, data, error, onClose }) {
  const cols = data && data.length ? Object.keys(data[0]) : [];
  const rows = data ? data.slice(0, 100) : [];
  return (
    <div className="absolute bottom-0 left-0 right-80 z-20" style={{ background: "#0f1216", borderTop: "1px solid #1c2025", maxHeight: "40vh" }}>
      <div className="flex items-center justify-between px-4 py-2" style={{ borderBottom: "1px solid #1c2025" }}>
        <div className="flex items-center gap-3">
          <span style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 11, color: "#b8bcc1", letterSpacing: "0.08em", textTransform: "uppercase" }}>
            preview · {nodeMeta(node.type).label}
          </span>
          <span style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 11, color: "#6b7280" }}>
            {data ? `${data.length} rows` : ""}
          </span>
        </div>
        <button onClick={onClose} style={{ color: "#6b7280" }}><X size={14} /></button>
      </div>
      <div className="overflow-auto" style={{ maxHeight: "calc(40vh - 40px)" }}>
        {error ? (
          <div className="p-4" style={{ color: "#e05555", fontSize: 12, fontFamily: "'JetBrains Mono', monospace" }}>{error}</div>
        ) : data && data.length ? (
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11, fontFamily: "'JetBrains Mono', monospace" }}>
            <thead>
              <tr style={{ background: "#14181d" }}>
                {cols.map((c) => (
                  <th key={c} style={{ padding: "6px 10px", textAlign: "left", color: "#7de38a", fontWeight: 500, borderBottom: "1px solid #1c2025", whiteSpace: "nowrap" }}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i} style={{ borderBottom: "1px solid #14181d" }}>
                  {cols.map((c) => (
                    <td key={c} style={{ padding: "5px 10px", color: "#b8bcc1", whiteSpace: "nowrap" }}>{String(r[c] ?? "")}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="p-4" style={{ color: "#6b7280", fontSize: 12 }}>No rows.</div>
        )}
      </div>
    </div>
  );
}

// ============================================================
// HELPERS
// ============================================================
function defaultData(type) {
  if (type === "filter") return { config: { column: "", op: "==", value: "" } };
  if (type === "join") return { config: { leftKey: "", rightKey: "", type: "inner" } };
  if (type === "aggregate") return { config: { func: "SUM", column: "", groupBy: "", alias: "" } };
  if (type === "input") return {};
  if (type === "output") return {};
  return {};
}

function nodeMeta(type) {
  const map = {
    input: { label: "Input", icon: <Upload size={12} />, color: "#6bb6ff", hasInput: false, hasOutput: true },
    filter: { label: "Filter", icon: <Filter size={12} />, color: "#7de38a", hasInput: true, hasOutput: true },
    join: { label: "Join", icon: <GitMerge size={12} />, color: "#d4a574", hasInput: true, hasOutput: true },
    aggregate: { label: "Aggregate", icon: <Sigma size={12} />, color: "#f0a050", hasInput: true, hasOutput: true },
    output: { label: "Output", icon: <Download size={12} />, color: "#c087e0", hasInput: true, hasOutput: false },
  };
  return map[type];
}

function nodeCenter(node, kind, handle) {
  if (!node) return null;
  const w = 200;
  const h = 90; // approximation
  let x = kind === "source" ? node.position.x + w + 7 : node.position.x - 7;
  let y = node.position.y + h / 2;
  if (node.type === "join" && kind === "target") {
    if (handle === "left") y = node.position.y + h * 0.4;
    if (handle === "right") y = node.position.y + h * 0.7;
  }
  return { x, y };
}

function getUpstreamColumns(nodeId, nodes, edges, results, visited = new Set()) {
  // Walk back recursively. If a node has a fresh result, use its keys.
  // Otherwise, for joins, merge columns from both inputs. For filters, pass through.
  if (visited.has(nodeId)) return null;
  visited.add(nodeId);
  const incoming = edges.filter((e) => e.target === nodeId);
  const cols = [];
  for (const e of incoming) {
    const src = nodes.find((n) => n.id === e.source);
    if (!src) continue;
    const res = results.get(e.source);
    if (res && res.length) {
      Object.keys(res[0]).forEach((c) => { if (!cols.includes(c)) cols.push(c); });
      continue;
    }
    if (src.data?.columns) {
      src.data.columns.forEach((c) => { if (!cols.includes(c)) cols.push(c); });
      continue;
    }
    // recurse upstream
    const upstream = getUpstreamColumns(src.id, nodes, edges, results, visited);
    if (upstream) upstream.forEach((c) => { if (!cols.includes(c)) cols.push(c); });
  }
  return cols.length ? cols : null;
}
