import { app } from "../../scripts/app.js";

// Frontend half of Hot Lazy Switch.
//
// The Python side declares all slots statically so the scheduler can see their
// lazy flag (Autogrow slots are invisible to it - see lazy_switch.py). This
// file owns everything else: it reveals sockets progressively, shows a name
// box for each connected slot, and rebuilds the combo options from those
// names.
//
// Slot names stay fixed: name_i always labels input_i. Array positions can
// change when unused rows are removed, so let LiteGraph preserve the links.

const NODE_ID = "HotLazySwitch";
const SELECTOR = "index";
const HIDDEN_TYPE = "hidden";
const SLOT_RE = /^(?:inputs\.)?input_(\d+)$/;
const NAME_RE = /^name_(\d+)$/;

function defaultName(i) {
  return `Input ${i + 1}`;
}

function nameWidgets(node) {
  return (node.widgets ?? [])
    .filter((w) => NAME_RE.test(w.name))
    .sort((a, b) => Number(a.name.slice(5)) - Number(b.name.slice(5)));
}

function slotIndex(name) {
  const m = SLOT_RE.exec(name ?? "");
  return m ? Number(m[1]) : null;
}

function findSlot(node, i) {
  return (node.inputs ?? []).find((s) => slotIndex(s.name) === i);
}

// All slot objects, stashed on first sight so removed ones can be put back
// with their original identity, name and type rather than reconstructed.
function allSlots(node) {
  const current = (node.inputs ?? [])
    .filter((s) => slotIndex(s.name) !== null)
    .sort((a, b) => slotIndex(a.name) - slotIndex(b.name));
  if (!current.length) return node.__hotSlots ?? null;

  if (!node.__hotSlots) {
    node.__hotSlots = current;
    return node.__hotSlots;
  }

  // configure() can replace every slot object. Rebind the cache to those
  // live objects while retaining removed slots for a later restore.
  for (const slot of current) {
    const i = slotIndex(slot.name);
    if (i >= 0 && i < node.__hotSlots.length) node.__hotSlots[i] = slot;
    else node.__hotSlots.push(slot);
  }
  node.__hotSlots.sort((a, b) => slotIndex(a.name) - slotIndex(b.name));
  return node.__hotSlots;
}

function setVisibleSockets(node, visible) {
  const stash = allSlots(node);
  if (!stash) return;

  let changed = false;

  // Trim from the end. A connected slot is never removed, so only empty
  // trailing rows go - which also means no link is ever destroyed here.
  for (let i = stash.length - 1; i >= visible; i--) {
    const idx = (node.inputs ?? []).findIndex((s) => slotIndex(s.name) === i);
    if (idx >= 0 && !node.isInputConnected(idx)) {
      node.removeInput(idx);
      changed = true;
    }
  }

  // Append restored sockets so existing targets never move. Widget inputs
  // occupy their widget rows, so this still renders data sockets in order.
  for (let i = 0; i < visible; i++) {
    if ((node.inputs ?? []).some((s) => slotIndex(s.name) === i)) continue;
    node.inputs.push(stash[i]);
    changed = true;
  }

  return changed;
}

// Setting widget.type = "hidden" alone is not enough in this build: the
// canvas leaves a phantom row for the last widget touched unless
// widget.hidden is also set.
//
// That still isn't the whole story for a widget that also has a matching
// entry in node.inputs (every widget does here, for "convert to input"
// support) - collapsing the widget's row doesn't remove that socket, so it
// stays a live drop target at a stale position (sometimes on top of a
// visible row, sometimes floating below the node entirely). Splicing it out
// of node.inputs while hidden, and back in on show, closes that off.
function widgetSlotIndices(node, name) {
  const indices = [];
  (node.inputs ?? []).forEach((slot, index) => {
    if (slot.name === name) indices.push(index);
  });
  return indices;
}

function removeHiddenSlots(node, widget) {
  const indices = widgetSlotIndices(node, widget.name);
  if (!indices.length) return;

  const connected = indices.find((index) => node.isInputConnected(index));
  const keep = connected ?? indices[0];
  widget.__hotHiddenSlot = node.inputs[keep];

  // Only unconnected duplicates are removed. removeInput performs the
  // normal link remapping; connected label wires are never discarded.
  for (let p = indices.length - 1; p >= 0; p--) {
    const index = indices[p];
    if (index !== keep && !node.isInputConnected(index)) node.removeInput(index);
  }
  if (connected === undefined) node.removeInput(keep);
}

function restoreHiddenSlot(node, widget) {
  const slot = widget.__hotHiddenSlot;
  delete widget.__hotHiddenSlot;
  if (!slot || widgetSlotIndices(node, widget.name).length) return;
  node.inputs.push(slot);
}

function setHidden(node, widget, hidden) {
  const indices = widgetSlotIndices(node, widget.name);
  // A promoted or converted label must keep both its wire and its visible row.
  if (hidden && indices.some((index) => node.isInputConnected(index))) hidden = false;

  if (hidden) {
    if (!widget.__hotHidden) {
      widget.__hotHidden = {
        type: widget.type,
        computeSize: widget.computeSize,
        hidden: widget.hidden,
        display: widget.element ? widget.element.style.display : undefined,
      };
      widget.type = HIDDEN_TYPE;
      widget.hidden = true;
      widget.computeSize = () => [0, -4];
      if (widget.element) widget.element.style.display = "none";
    }
    // Reconcile the slot even when the widget was already hidden: graph
    // restoration can put a cached socket back behind our back.
    removeHiddenSlots(node, widget);
    return;
  }

  if (!widget.__hotHidden) return;
  const prev = widget.__hotHidden;
  widget.type = prev.type;
  widget.hidden = prev.hidden;
  widget.computeSize = prev.computeSize;
  if (widget.element) widget.element.style.display = prev.display ?? "";
  delete widget.__hotHidden;
  restoreHiddenSlot(node, widget);
}

function labelFor(widget, i) {
  const v = typeof widget?.value === "string" ? widget.value.trim() : "";
  return v || defaultName(i);
}

function eachNode(graph, callback, visited = new Set()) {
  if (!graph || visited.has(graph)) return;
  visited.add(graph);
  for (const node of Array.from(graph.nodes ?? [])) {
    callback(node);
    if (isSubgraphNode(node)) eachNode(node.subgraph, callback, visited);
  }
}

function isSubgraphNode(node) {
  if (!node?.subgraph) return false;
  return typeof node.isSubgraphNode === "function" ? node.isSubgraphNode() : true;
}

function resolveLink(graph, link) {
  if (typeof link?.resolve === "function") return link.resolve(graph);
  const inputNode = graph.getNodeById?.(link?.target_id);
  return { inputNode, input: inputNode?.inputs?.[link?.target_slot] };
}

// Follow the actual boundary links, not the host input's display name. The
// same resolver handles nested promotions and repeated subgraph instances.
function resolvePromotion(host, input, seen = new Set()) {
  const boundary = input?._subgraphSlot;
  if (!boundary || seen.has(boundary)) return null;
  seen.add(boundary);

  for (const linkId of boundary.linkIds ?? []) {
    const link = host.subgraph.getLink?.(linkId);
    if (!link) continue;
    const resolved = resolveLink(host.subgraph, link);
    const sourceNode = resolved?.inputNode;
    const targetInput = resolved?.input;
    if (!sourceNode || !targetInput) continue;

    if (isSubgraphNode(sourceNode)) {
      const nestedInput = sourceNode.inputs?.find((candidate) =>
        candidate === targetInput ||
        (targetInput?._subgraphSlot && candidate?._subgraphSlot === targetInput._subgraphSlot) ||
        (targetInput?.widgetId && candidate?.widgetId === targetInput.widgetId)
      );
      const nested = resolvePromotion(sourceNode, nestedInput ?? targetInput, new Set(seen));
      if (nested) return nested;
      continue;
    }

    const widget = sourceNode.getWidgetFromSlot?.(targetInput) ??
      sourceNode.widgets?.find((w) => w.name === (targetInput.widget?.name ?? targetInput.name));
    if (sourceNode.type === NODE_ID && widget?.name === SELECTOR) {
      return { node: sourceNode, widget };
    }
  }
  return null;
}

function updateCombo(combo, options, signature, state) {
  const previousValue = combo.value;
  let value = previousValue;

  // A rename is safe only while the connected slot topology is unchanged.
  // The saved slot, rather than a filename or a generic Input N, owns the
  // identity. Connection changes and stale values are left for Python to reject.
  const previousPosition = state?.signature === signature
    ? state.options?.indexOf(previousValue) ?? -1
    : -1;
  if (!options.includes(value) && previousPosition >= 0) {
    value = options[previousPosition];
  }

  const previousOptions = Array.from(combo.options?.values ?? []);
  const changed = previousOptions.length !== options.length ||
    previousOptions.some((option, index) => option !== options[index]);
  if (changed) combo.options = { ...(combo.options ?? {}), values: [...options] };
  if (value !== previousValue) combo.value = value;

  state.signature = signature;
  state.options = [...options];
}

function syncPromotedHosts(sourceNode = null) {
  if (!app.rootGraph) return;
  eachNode(app.rootGraph, (host) => {
    if (!isSubgraphNode(host)) return;
    for (const input of host.inputs ?? []) {
      const resolved = resolvePromotion(host, input);
      if (!resolved || (sourceNode && resolved.node !== sourceNode)) continue;

      const widget = host.getWidgetFromSlot?.(input) ?? input._widget;
      const values = resolved.widget.options?.values;
      if (!widget || widget.type !== "combo" || !Array.isArray(values)) continue;

      let state = input.__hotLazySwitchState;
      if (!state || state.sourceNode !== resolved.node) {
        state = { sourceNode: resolved.node };
        input.__hotLazySwitchState = state;
      }
      updateCombo(
        widget,
        [...values],
        resolved.node.__hotSignature ?? "",
        state,
      );
    }
  });
}

function syncAll() {
  if (!app.rootGraph) return;
  const nodes = [];
  eachNode(app.rootGraph, (node) => nodes.push(node));
  for (const node of nodes) {
    if (node.type === NODE_ID) sync(node, false);
  }
  syncPromotedHosts();
}

function resetState() {
  eachNode(app.rootGraph, (node) => {
    node.__hotLazyComboState = undefined;
    node.__hotSignature = undefined;
    if (isSubgraphNode(node)) {
      for (const input of node.inputs ?? []) delete input.__hotLazySwitchState;
    }
  });
}

function sync(node, propagate = true) {
  if (app.configuringGraph) return;

  const combo = (node.widgets ?? []).find((w) => w.name === SELECTOR);
  if (!combo) return;

  const widgets = nameWidgets(node);
  if (!widgets.length) return;
  if (!allSlots(node)) return;

  const max = Math.min(widgets.length, node.__hotSlots.length);

  const connected = [];
  const optionSlots = [];
  let last = -1;
  for (let i = 0; i < max; i++) {
    const index = (node.inputs ?? []).findIndex((s) => slotIndex(s.name) === i);
    const wired = index >= 0 && node.isInputConnected(index);
    connected.push(wired);
    if (wired) {
      optionSlots.push(i);
      last = i;
    }
  }

  // Show every slot up to one past the last connection, so there is always
  // somewhere to plug the next thing in. A gap left by a pulled wire stays
  // visible and reusable rather than closing up under the user.
  setVisibleSockets(node, Math.min(Math.max(last + 2, 1), max));

  // Links are temporarily absent during graph restoration. Keep slot names
  // even while disconnected so loading or rewiring cannot erase saved labels.
  widgets.forEach((w, i) => {
    const wired = i < max && connected[i];
    setHidden(node, w, !wired);
  });

  const labels = [];
  for (let i = 0; i < max; i++) {
    if (connected[i]) labels.push(labelFor(widgets[i], i));
  }

  // Nothing wired yet: keep one placeholder so the dropdown is not empty.
  // Choosing it fails in Python with "is not connected", which is accurate.
  const options = labels.length ? labels : [defaultName(0)];
  const signature = optionSlots.join(",");
  const state = node.__hotLazyComboState ??= {};
  updateCombo(combo, options, signature, state);
  node.__hotSignature = signature;

  for (let i = 0; i < max; i++) {
    const slot = findSlot(node, i);
    if (slot) slot.label = connected[i] ? labelFor(widgets[i], i) : defaultName(i);
  }

  const size = node.computeSize?.();
  if (size) {
    node.setSize?.([Math.max(node.size?.[0] ?? size[0], size[0]), size[1]]);
  }

  node.setDirtyCanvas?.(true, true);
  if (propagate) syncPromotedHosts(node);
}

function hookNameWidgets(node) {
  for (const w of nameWidgets(node)) {
    if (w.__hotHooked) continue;
    w.__hotHooked = true;

    const original = w.callback;
    w.callback = function (...args) {
      const result = original?.apply(this, args);
      sync(node);
      return result;
    };
  }

  // Promotion invokes the source widget callback after creating the host
  // projection, so this also covers a newly promoted selector.
  const combo = (node.widgets ?? []).find((w) => w.name === SELECTOR);
  if (combo && !combo.__hotHooked) {
    combo.__hotHooked = true;
    const original = combo.callback;
    combo.callback = function (...args) {
      const result = original?.apply(this, args);
      sync(node);
      return result;
    };
  }
}

app.registerExtension({
  name: "HotComfy.HotLazySwitch",

  async afterConfigureGraph() {
    resetState();
    syncAll();
    requestAnimationFrame(() => syncAll());
  },

  async refreshComboInNodes() {
    requestAnimationFrame(() => syncAll());
  },

  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_ID) return;

    const onNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function (...args) {
      const result = onNodeCreated?.apply(this, args);
      const node = this;
      allSlots(node); // stash all ten before any are trimmed
      hookNameWidgets(node);
      sync(node);
      return result;
    };

    const onConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function (...args) {
      const result = onConfigure?.apply(this, args);
      const node = this;
      resetState();
      hookNameWidgets(node);
      requestAnimationFrame(() => sync(node));
      return result;
    };

    const onConnectionsChange = nodeType.prototype.onConnectionsChange;
    nodeType.prototype.onConnectionsChange = function (...args) {
      const result = onConnectionsChange?.apply(this, args);
      const node = this;
      // Deferred so a disconnect-then-connect rewire settles into one update.
      requestAnimationFrame(() => sync(node));
      return result;
    };
  },
});
