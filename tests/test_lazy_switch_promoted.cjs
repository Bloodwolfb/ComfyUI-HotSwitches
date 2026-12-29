const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const sourcePath = path.join(__dirname, '../js/lazy_switch.js');
const source = fs.readFileSync(sourcePath, 'utf8').replace(/^import .*;\r?\n/gm, '');

async function harness() {
  let extension;
  const frames = [];
  const app = { configuringGraph: false, registerExtension(e) { extension = e; } };
  const context = vm.createContext({ app, requestAnimationFrame(fn) { frames.push(fn); } });
  vm.runInContext(source, context, { filename: sourcePath });

  class Node {
    constructor(id = 14) {
      this.id = id;
      this.type = 'HotLazySwitch';
      this.inputs = Array.from({ length: 10 }, (_, i) => ({ name: `input_${i}`, link: null }));
      this.widgets = [
        { name: 'index', type: 'combo', value: 'Input 1', options: { values: Array.from({ length: 10 }, (_, i) => `Input ${i + 1}`) } },
        ...Array.from({ length: 10 }, (_, i) => ({ name: `name_${i}`, type: 'text', value: `Input ${i + 1}` })),
        { name: 'unload_previous_model', type: 'toggle', value: true },
      ];
      this.graph = { links: {} };
      this.nextLink = 100;
      this.size = [300, 200];
    }
    isInputConnected(index) { return this.inputs[index]?.link != null; }
    removeInput(index) {
      this.inputs.splice(index, 1);
      for (const link of Object.values(this.graph.links)) {
        if (link.target_slot > index) link.target_slot--;
      }
    }
    connect(name, originId = 100) {
      const index = this.inputs.findIndex(slot => slot.name === name);
      assert.ok(index >= 0, `Missing input: ${name}`);
      const link = { id: this.nextLink++, origin_id: originId, origin_slot: 0, target_id: this.id, target_slot: index, type: 'STRING' };
      this.graph.links[link.id] = link;
      this.inputs[index].link = link.id;
      return link;
    }
    disconnect(name) {
      const index = this.inputs.findIndex(slot => slot.name === name);
      const link = this.inputs[index]?.link;
      if (link != null) {
        delete this.graph.links[link];
        this.inputs[index].link = null;
      }
    }
    computeSize() { return [300, 200]; }
    setSize(size) { this.size = size; }
    setDirtyCanvas() {}
  }
  await extension.beforeRegisterNodeDef(Node, { name: 'HotLazySwitch' });
  return { app, Node, sync: vm.runInContext('sync', context), flush() { while (frames.length) frames.shift()(); } };
}

function makeSwitch(h, labels = ['Alpha', 'Beta', 'Gamma'], selected = 'Beta') {
  h.app.configuringGraph = true;
  const node = new h.Node();
  node.onNodeCreated();
  node.inputs.push({ name: 'index', link: null });
  h.app.configuringGraph = false;
  node.widgets.forEach((widget, index) => {
    if (index === 0) widget.value = selected;
    else if (index <= labels.length) widget.value = labels[index - 1];
  });
  labels.forEach((_, index) => node.connect(`input_${index}`));
  node.onConfigure({});
  h.flush();
  return node;
}

function graphWith(nodes, links = {}) {
  return {
    nodes,
    links,
    getNodeById(id) { return nodes.find(node => String(node.id) === String(id)); },
    getLink(id) { return links[id]; },
  };
}

function makeHost(h, node, id = 15, boundaryName = 'index') {
  const selectorSlot = node.inputs.findIndex(slot => slot.name === 'index');
  const link = { id: 10, origin_id: -10, origin_slot: 0, target_id: node.id, target_slot: selectorSlot, type: 'COMBO' };
  node.graph.links[link.id] = link;
  node.inputs[selectorSlot].link = link.id;
  const widget = {
    name: 'index', type: 'combo', value: node.widgets[0].value,
    options: { values: Array.from({ length: 10 }, (_, i) => `Input ${i + 1}`) },
  };
  const boundary = { name: boundaryName, linkIds: [link.id] };
  const input = { name: boundaryName, _subgraphSlot: boundary, _widget: widget };
  const host = {
    id, type: 'test-subgraph', inputs: [input], widgets: [widget],
    isSubgraphNode() { return true; },
    getWidgetFromSlot() { return widget; },
  };
  host.subgraph = graphWith([node], { ...node.graph.links, [link.id]: link });
  return { host, widget, input, link };
}

function values(widget) { return Array.from(widget.options.values ?? []); }

test('promoted host gets connected labels without replacing its saved value', async () => {
  const h = await harness();
  const node = makeSwitch(h);
  const { host, widget } = makeHost(h, node);
  h.app.rootGraph = { nodes: [host] };
  widget.value = 'Beta';
  h.sync(node);
  assert.deepEqual(values(widget), ['Alpha', 'Beta', 'Gamma']);
  assert.equal(widget.value, 'Beta');
  assert.notEqual(widget.options.values, node.widgets[0].options.values);
});

test('multiple hosts keep independent selections through a rename', async () => {
  const h = await harness();
  const node = makeSwitch(h);
  const first = makeHost(h, node, 15);
  const second = makeHost(h, node, 16);
  first.widget.value = 'Beta';
  second.widget.value = 'Alpha';
  h.app.rootGraph = { nodes: [first.host, second.host] };
  h.sync(node);
  node.widgets[1].value = 'Alpha renamed';
  node.widgets[1].callback();
  assert.equal(first.widget.value, 'Beta');
  assert.equal(second.widget.value, 'Alpha renamed');
  assert.deepEqual(values(first.widget), ['Alpha renamed', 'Beta', 'Gamma']);
  assert.deepEqual(values(second.widget), ['Alpha renamed', 'Beta', 'Gamma']);
});

test('nested promotion follows links through a renamed boundary input', async () => {
  const h = await harness();
  const node = makeSwitch(h);
  const inner = makeHost(h, node, 16, 'renamed-inner');
  const outerWidget = {
    name: 'index', type: 'combo', value: 'Beta',
    options: { values: ['Input 1', 'Input 2'] },
  };
  const outerBoundary = { name: 'renamed-outer', linkIds: [20] };
  const outerInput = { name: 'renamed-outer', _subgraphSlot: outerBoundary, _widget: outerWidget };
  const outer = {
    id: 15, type: 'test-subgraph', inputs: [outerInput], widgets: [outerWidget],
    isSubgraphNode() { return true; },
    getWidgetFromSlot() { return outerWidget; },
  };
  const outerLink = { id: 20, origin_id: -10, origin_slot: 0, target_id: inner.host.id, target_slot: 0, type: 'COMBO' };
  outer.subgraph = graphWith([inner.host], { 20: outerLink });
  h.app.rootGraph = { nodes: [outer] };
  h.sync(node);
  assert.deepEqual(values(inner.widget), ['Alpha', 'Beta', 'Gamma']);
  assert.deepEqual(values(outerWidget), ['Alpha', 'Beta', 'Gamma']);
  assert.equal(outerWidget.value, 'Beta');
});

test('an invalid host value is not silently remapped by a later rename', async () => {
  const h = await harness();
  const node = makeSwitch(h);
  const { host, widget } = makeHost(h, node);
  h.app.rootGraph = { nodes: [host] };
  widget.value = 'Alpha';
  h.sync(node);
  widget.value = 'Stale choice';
  node.widgets[1].value = 'Alpha renamed';
  node.widgets[1].callback();
  assert.equal(widget.value, 'Stale choice');
});

test('same-sized connection change leaves a stale selection visible instead of choosing a neighbor', async () => {
  const h = await harness();
  const node = makeSwitch(h, ['Alpha', 'Beta', 'Gamma'], 'Alpha');
  const { host, widget } = makeHost(h, node);
  h.app.rootGraph = { nodes: [host] };
  h.sync(node);
  assert.equal(widget.value, 'Alpha');
  node.disconnect('input_0');
  node.connect('input_2');
  h.sync(node);
  assert.deepEqual(values(widget), ['Beta', 'Gamma']);
  assert.equal(widget.value, 'Alpha');
});
