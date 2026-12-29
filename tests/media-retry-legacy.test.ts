import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import timers from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { imageLedger, imageState, readImageBatches } from '../server/workflows/image-batches.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';
import { entries, setup } from './fixtures/media-retry.ts';

async function fixture(t: TestContext, kind: 'image' | 'video' = 'image') {
  // The local gateway has already settled each task by its first poll.
  const delay = timers.setTimeout;
  const mock = t.mock.method(timers, 'setTimeout', (ms: number, value: unknown, options: object) =>
    delay(ms === 2500 ? 0 : ms, value, options));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const f = await setup(t, kind, 4);
  const { args, project, studio, store } = f;
  const disk = new ProjectStore(path.dirname(project.rootDir), {}, {});
  assert.equal(disk.mediaBatches, false);
  const providers = createWorkflowProviderAdapter(studio.providers);
  const legacy = () => new WorkflowExecutor(disk, providers).runNode(...args);
  const canvas = () => store.getCanvas(args[0], args[1]);
  const ledger = () => readImageBatches(imageLedger(project.rootDir, args[1], args[2]));
  const partial = async (index = 2, unknown = false) => {
    f.fault(index, unknown);
    assert.ok(!(await f.submit()).ok);
    f.clear();
    const view = await f.view();
    assert.equal(view?.state, unknown ? 'retry' : 'partial');
    assert.equal(view.remaining, 4 - index);
    return f.choose(unknown ? 'recover' : 'fill');
  };
  return { ...f, disk, providers, legacy, canvas, ledger, partial };
}

for (const kind of ['image', 'video'] as const) {
  test(kind + ' reopened after a flag-off run keeps all four new outputs and rejects old choices', async t => {
    const f = await fixture(t, kind);
    const choice = await f.partial();
    const rows = f.ledger();
    const before = f.keys();
    await f.legacy();
    const canvas = await f.canvas();
    const node = canvas.nodes[0];
    assert.equal(node.data.outputAssets?.length, 4);
    assert.equal(node.data.takeHistory?.length, 6);
    assert.deepEqual(f.keys().slice(before.length), [0, 1, 2, 3].map(i => node.data.lastJobId + ':shot-b' + i));
    if (kind === 'video') {
      const orders = (await f.store.getProject(f.args[0])).videoOrders!;
      assert.equal(orders.length, 7);
      assert.ok(orders.slice(-4).every(o => o.status === 'saved' && !o.batch));
    }
    const keys = f.keys();
    assert.equal(await f.view(), null);
    for (const action of ['fill', 'all', 'recover'] as const) {
      assert.equal((await f.submit({ ...choice, action })).status, 409);
    }
    assert.deepEqual(f.keys(), keys);
    assert.deepEqual(await f.canvas(), canvas);
    assert.deepEqual(f.ledger(), rows);
    if (kind === 'image') {
      assert.ok(!imageState(f.project.rootDir, canvas.id, node)?.needsRun);
      await f.store.updateProject(f.args[0], { tags: ['adaptation'] });
      await f.reopen().runWorkflow(f.args[0], f.args[1], { all: true });
      assert.deepEqual(f.keys(), keys);
      assert.deepEqual((await f.canvas()).nodes, canvas.nodes);
    }
  });
}

for (const index of [0, 2]) {
  test('a video provider without receipts supersedes a batch interrupted at slot ' + index, async t => {
    const f = await fixture(t, 'video');
    const choice = await f.partial(index);
    const orders = (await f.store.getProject(f.args[0])).videoOrders;
    let calls = 0;
    await new WorkflowExecutor(f.disk, {
      ...f.providers,
      async generateVideo(input) {
        await input.beforeDispatch?.();
        calls++;
        return { model: 'mock', outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }] };
      },
    }).runNode(...f.args);
    assert.equal(calls, 4);
    assert.deepEqual((await f.store.getProject(f.args[0])).videoOrders, orders);
    const canvas = await f.canvas();
    assert.equal(canvas.nodes[0].data.outputAssets?.length, 4);
    assert.equal(await f.view(), null);
    assert.equal((await f.submit(choice)).status, 409);
    assert.equal(f.keys().length, index + 1);
    assert.deepEqual(await f.canvas(), canvas);
    assert.equal((await f.submit()).status, 200);
    const first = f.keys().at(-4)!.split('-b0-')[0];
    assert.notEqual(first, orders![0].batch!.id);
    assert.deepEqual(f.keys().slice(index + 1), [0, 1, 2, 3].map(i => first + '-b' + i + '-r0'));
  });
}

for (const route of ['node', 'all', 'stale', 'from', 'mcpNode', 'mcpWorkflow', 'agentNode', 'agentWorkflow',
  'executorNode', 'executorWorkflow'] as const) {
  test(route + ' explicitly running again after a legacy image run starts four fresh orders', async t => {
    const f = await fixture(t);
    await f.partial();
    const [old] = f.ledger();
    await f.legacy();
    const previous = (await f.canvas()).nodes[0].data;
    const before = f.keys().length;
    await (await entries(f))[route]();
    const [next, retained] = f.ledger();
    assert.deepEqual(retained, old);
    assert.notEqual(next.id, old.id);
    assert.deepEqual(f.keys().slice(before), [0, 1, 2, 3].map(i => next.id + '-b' + i + '-r0'));
    const current = (await f.canvas()).nodes[0].data;
    assert.deepEqual(current.takeHistory?.slice(0, 6), previous.takeHistory);
    assert.deepEqual(current.outputAssets?.map(a => a.id), next.items.map(item => item.outputs![0].id));
  });
}

test('selecting an older complete take and undoing the selection preserve a genuine partial batch', async t => {
  const f = await fixture(t);
  await f.legacy();
  const previous = await f.canvas();
  f.fault(6);
  assert.ok(!(await f.submit()).ok);
  f.clear();
  const snapshot = await f.canvas();
  const choice = await f.choose();
  await f.studio.executor.selectNodeTake(...f.args, 3);
  assert.deepEqual((await f.canvas()).nodes[0].data.outputAssets, previous.nodes[0].data.outputAssets);
  assert.equal((await f.view())?.remaining, 2);
  await f.store.updateCanvas(f.args[0], f.args[1], { nodes: snapshot.nodes, edges: snapshot.edges });
  assert.deepEqual(await f.choose(), choice);
  const before = f.keys().length;
  const [batch] = f.ledger();
  assert.equal((await f.submit(choice)).status, 200);
  assert.deepEqual(f.keys().slice(before), [batch.id + '-b2-r1', batch.id + '-b3-r0']);
});

test('undo to a snapshot without the saved images cannot silently start a new batch', async t => {
  const f = await fixture(t);
  await f.legacy();
  const previous = await f.canvas();
  f.fault(6);
  assert.ok(!(await f.submit()).ok);
  f.clear();
  await f.store.updateCanvas(f.args[0], f.args[1], { nodes: previous.nodes, edges: previous.edges });
  assert.equal((await f.view())?.state, 'check');
  const keys = f.keys();
  await assert.rejects(f.reopen().runWorkflow(f.args[0], f.args[1], { all: true }), /on the node/);
  assert.deepEqual(f.keys(), keys);
});

for (const index of [0, 2]) {
  test('unconfirmed image at slot ' + index + ' survives a newer legacy result without replay or replacement', async t => {
    const f = await fixture(t);
    const choice = await f.partial(index, true);
    const rows = f.ledger();
    await f.legacy();
    const canvas = await f.canvas();
    const keys = f.keys();
    assert.equal((await f.view())?.state, 'check');
    assert.equal((await f.submit(choice)).status, 409);
    for (const run of Object.values(await entries(f))) await assert.rejects(run(), /on the node/);
    assert.deepEqual(f.keys(), keys);
    assert.deepEqual(f.ledger(), rows);
    assert.deepEqual(await f.canvas(), canvas);
  });
}

test('charged image failure remains visible after a legacy result', async t => {
  const f = await fixture(t);
  f.state.imageFailureCost = 0.26;
  f.state.imageTerminal = 'failed';
  assert.ok(!(await f.submit()).ok);
  f.state.imageTerminal = undefined;
  await f.legacy();
  assert.equal((await f.view())?.state, 'charged');
  assert.equal((await f.submit()).status, 409);
  assert.equal(f.keys().length, 5);
});

for (const index of [0, 2]) {
  test('checking accepted image ' + index + ' after a legacy run saves it only in history', async t => {
    const f = await fixture(t);
    f.state.onImageSubmitted = () => { f.state.imagePollUnauthorized = f.state.imageTasks === index + 1; };
    assert.ok(!(await f.submit()).ok);
    f.clear();
    f.state.imagePollUnauthorized = false;
    await f.legacy();
    const keys = f.keys();
    const before = (await f.canvas()).nodes[0].data;
    const [batch] = f.ledger();
    const order = batch.items[index];
    assert.equal(order.status, 'submitted');
    assert.equal((await f.view())?.state, 'lookup');
    const polls = f.state.imageLookups.length;
    await f.reopen().runNode(...f.args, { mediaChoice: await f.choose('recover') });
    assert.deepEqual(f.state.imageLookups.slice(polls), [order.taskId]);
    const data = (await f.canvas()).nodes[0].data;
    assert.deepEqual(data.outputAssets, before.outputAssets);
    assert.equal(data.activeTakeIndex, before.activeTakeIndex);
    assert.deepEqual(data.takeHistory?.slice(0, -1), before.takeHistory);
    assert.equal(data.takeHistory?.at(-1)?.id, 'take-' + order.key);
    assert.equal(data.takeHistory?.at(-1)?.outputAssets?.length, 1);
    assert.equal(await f.view(), null);
    assert.deepEqual(f.keys(), keys);
  });
}

for (const kind of ['image', 'video'] as const) {
  test(kind + ' interrupted legacy run keeps its intermediate selection and blocks the earlier fill', async t => {
    const f = await fixture(t, kind);
    const choice = await f.partial();
    let calls = 0;
    if (kind === 'image') {
      f.fault(4);
      await assert.rejects(f.legacy());
      f.clear();
    } else {
      await assert.rejects(new WorkflowExecutor(f.disk, {
        ...f.providers,
        async generateVideo(input) {
          await input.beforeDispatch?.();
          if (++calls === 3) throw new Error('interrupted');
          return { model: 'mock', outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }] };
        },
      }).runNode(...f.args), /interrupted/);
    }
    const canvas = await f.canvas();
    const data = canvas.nodes[0].data;
    assert.equal(data.takeHistory?.length, 4);
    assert.equal(data.activeTakeIndex, 3);
    assert.equal(data.takeHistory?.at(-1)?.durationMs, undefined);
    const keys = f.keys();
    assert.equal((await f.view())?.state, 'check');
    assert.equal((await f.submit(choice)).status, 409);
    assert.equal((await f.submit(await f.choose('fill'))).status, 409);
    for (const run of Object.values(await entries(f))) await assert.rejects(run(), /on the node/);
    assert.deepEqual(f.keys(), keys);
    assert.deepEqual(await f.canvas(), canvas);

    await f.store.updateNode(...f.args, { data: { prompt: 'new direction' } });
    assert.equal((await f.view())?.state, 'changed');
    assert.equal((await f.submit()).status, 409);
    assert.equal((await f.submit(await f.choose('fill'))).status, 409);
    assert.deepEqual(f.keys(), keys);
    const response = await f.submit(await f.choose('all'));
    assert.equal(response.status, 200, await response.text());
    const next = f.keys().at(-4)!.split('-b0-')[0];
    assert.notEqual(next, keys[0]!.split('-b0-')[0]);
    assert.deepEqual(f.keys().slice(keys.length), [0, 1, 2, 3].map(i => next + '-b' + i + '-r0'));
    const restarted = (await f.canvas()).nodes[0].data;
    // prepareTakeHistory fingerprints the previously selected image when committing the next run.
    const outputDigest = hash('sha256', JSON.stringify([['image', hash('sha256', VALID_PNG_BUFFER)]]));
    const expected = data.takeHistory?.map((take, i) => kind === 'image' && i === 3 ? { ...take, outputDigest } : take);
    assert.deepEqual(restarted.takeHistory?.slice(0, 4), expected);
    assert.equal(restarted.activeTakeIndex, 7);
    assert.equal(restarted.outputAssets?.length, 4);
    assert.equal(await f.view(), null);
  });
}

test('a confirmed provider change can restart an interrupted image run through the account fallback', async t => {
  const f = await fixture(t);
  await f.partial();
  f.fault(4);
  await assert.rejects(f.legacy());
  f.clear();
  const before = f.keys();
  await f.store.updateNode(...f.args, { data: { providerId: 'atlascloud', model: 'nano-banana-3' } });
  assert.equal((await f.view())?.state, 'changed');
  const response = await f.submit(await f.choose('all'));
  assert.equal(response.status, 200, await response.text());
  const [next, old] = f.ledger();
  assert.notEqual(next.id, old.id);
  assert.deepEqual(f.keys().slice(before.length), [0, 1, 2, 3].map(i => next.id + '-b' + i + '-r0'));
  assert.equal(await f.view(), null);
});

for (const kind of ['image', 'video'] as const) {
  const provider = { providerId: 'atlascloud', model: kind === 'image' ? 'nano-banana-3' : 'magi-2' };
  for (const patch of [{ prompt: 'revised' }, { batchCount: 3 }, provider]) {
    test(kind + ' undo permits only a confirmed fresh run after changing ' + Object.keys(patch)[0], async t => {
      const f = await fixture(t, kind);
      const before = await f.canvas();
      const stale = await f.partial();
      const keys = f.keys();
      await f.store.updateCanvas(f.args[0], f.args[1], { nodes: before.nodes, edges: before.edges });
      assert.equal((await f.view())?.state, 'check');
      assert.equal((await f.submit(await f.choose('all'))).status, 409);
      await f.store.updateNode(...f.args, { data: patch });
      assert.equal((await f.view())?.state, 'changed');
      assert.equal((await f.submit(stale)).status, 409);
      assert.equal((await f.submit(await f.choose('fill'))).status, 409);
      for (const run of Object.values(await entries(f))) await assert.rejects(run(), /on the node/);
      assert.deepEqual(f.keys(), keys);
      const response = await f.submit(await f.choose('all'));
      assert.equal(response.status, 200, await response.text());
      const count = 'batchCount' in patch ? patch.batchCount ?? 4 : 4;
      const next = f.keys()[keys.length]!.split('-b0-')[0];
      assert.notEqual(next, keys[0]!.split('-b0-')[0]);
      assert.deepEqual(f.keys().slice(keys.length), Array.from({ length: count }, (_, i) => next + '-b' + i + '-r0'));
      assert.equal((await f.canvas()).nodes[0].data.outputAssets?.length, count);
      assert.equal(await f.view(), null);
    });
  }

  test(kind + ' undo and changed inputs cannot replace an unresolved order', async t => {
    const f = await fixture(t, kind);
    const before = await f.canvas();
    const stale = await f.partial(2, true);
    const keys = f.keys();
    await f.store.updateCanvas(f.args[0], f.args[1], { nodes: before.nodes, edges: before.edges });
    await f.store.updateNode(...f.args, { data: { prompt: 'revised' } });
    assert.equal((await f.view())?.state, 'check');
    assert.equal((await f.submit(stale)).status, 409);
    assert.equal((await f.submit(await f.choose('all'))).status, 409);
    for (const run of Object.values(await entries(f))) await assert.rejects(run(), /on the node/);
    assert.deepEqual(f.keys(), keys);
  });
}

test('history-only recovery leaves the interrupted selection incomplete for adaptation', async t => {
  const f = await fixture(t);
  f.state.onImageSubmitted = () => { f.state.imagePollUnauthorized = f.state.imageTasks === 4; };
  assert.ok(!(await f.submit()).ok);
  f.clear();
  f.state.imagePollUnauthorized = false;
  f.fault(5);
  await assert.rejects(f.legacy());
  f.clear();
  const keys = f.keys();
  const before = (await f.canvas()).nodes[0].data;
  assert.equal(before.status, 'error');
  assert.equal(before.outputAssets?.length, 1);
  const [batch] = f.ledger();
  await f.reopen().runNode(...f.args, { mediaChoice: await f.choose('recover') });
  const after = (await f.canvas()).nodes[0].data;
  assert.deepEqual(f.keys(), keys);
  assert.deepEqual(after.outputAssets, before.outputAssets);
  assert.equal(after.activeTakeIndex, before.activeTakeIndex);
  assert.equal(after.takeHistory?.at(-1)?.id, 'take-' + batch.items[3].key);
  assert.equal(after.status, before.status);
  assert.equal(after.errorMessage, before.errorMessage);
  await f.store.updateProject(f.args[0], { tags: ['adaptation'] });
  await f.reopen().runWorkflow(f.args[0], f.args[1], { all: true });
  const [next] = f.ledger();
  assert.notEqual(next.id, batch.id);
  assert.deepEqual(f.keys().slice(keys.length), [0, 1, 2, 3].map(i => next.id + '-b' + i + '-r0'));
  assert.equal((await f.canvas()).nodes[0].data.outputAssets?.length, 4);
});
