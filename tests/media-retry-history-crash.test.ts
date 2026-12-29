import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import timers from 'node:timers/promises';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { imageLedger, readImageBatches } from '../server/workflows/image-batches.ts';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';
import { setup } from './fixtures/media-retry.ts';

type Kind = 'image' | 'video';

async function replacement(t: TestContext, kind: Kind, slot: number, complete: boolean) {
  // The mock gateway settles on the first poll.
  const delay = timers.setTimeout;
  const mock = t.mock.method(timers, 'setTimeout', (ms: number, value: unknown, options: object) =>
    delay(ms === 2500 ? 0 : ms, value, options));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const f = await setup(t, kind, 4);
  const { args, state, store, project } = f;
  const [id, canvasId, nodeId] = args;
  const root = path.dirname(project.rootDir);
  const selection = async () => (await store.getCanvas(id, canvasId)).nodes[0].data;
  state.onImageSubmitted = () => { state.imagePollUnauthorized = state.imageTasks === slot; };
  state.onVideoAccepted = () => { if (f.keys().length === slot) state.pollFailure = { status: 401, body: {} }; };
  assert.ok(!(await f.submit()).ok);
  assert.equal(f.keys().length, slot);
  f.clear();
  state.imagePollUnauthorized = false;
  state.pollFailure = state.onVideoAccepted = undefined;
  const disk = new ProjectStore(root, {}, {});
  const providers = createWorkflowProviderAdapter(f.studio.providers);
  let orderId = '';
  let takeId: string;
  if (kind === 'image') {
    const item = readImageBatches(imageLedger(project.rootDir, canvasId, nodeId))[0].items[slot - 1];
    assert.equal(item.status, 'submitted');
    assert.ok(item.taskId);
    takeId = 'take-' + item.key;
    if (!complete) f.fault(slot + 1);
    const legacy = new WorkflowExecutor(disk, providers).runNode(...args);
    if (complete) await legacy;
    else await assert.rejects(legacy);
    f.clear();
  } else {
    const order = (await store.getProject(id)).videoOrders!.at(-1)!;
    assert.ok(order.taskId);
    orderId = order.id;
    takeId = order.take.id;
    // Generate replacement takes separately so the legacy provider cannot settle the pending video.
    const original = (await store.getCanvas(id, canvasId)).nodes[0];
    await store.addNode(id, canvasId, { ...original, id: 'replacement', data: {
      ...original.data, status: 'idle', outputAssets: undefined, takeHistory: undefined, activeTakeIndex: undefined,
    } });
    let sent = 0;
    const legacy = new WorkflowExecutor(disk, { ...providers, async generateVideo(input) {
      await input.beforeDispatch?.();
      if (++sent === 2 && !complete) throw new Error('interrupted');
      return { model: 'mock', outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }] };
    } }).runNode(id, canvasId, 'replacement');
    if (complete) await legacy;
    else await assert.rejects(legacy, /interrupted/);
    const newer = (await store.getCanvas(id, canvasId)).nodes.find(n => n.id === 'replacement')!.data;
    const history = [...(original.data.takeHistory ?? []), ...newer.takeHistory!];
    await store.updateCanvas(id, canvasId, { nodes: [{ ...original, data: {
      ...newer, takeHistory: history, activeTakeIndex: history.length - 1,
    } }] });
  }
  await store.updateProject(id, { tags: ['adaptation'] });
  const before = await selection();
  assert.equal(before.status, complete ? 'completed' : 'error');
  assert.equal(before.outputAssets?.length, complete ? 4 : 1);
  const child = (phase: string, read = 'direct') => fork(new URL('./fixtures/history-lookup-process.ts', import.meta.url),
    [root, ...args, orderId, takeId, phase, read], { execArgv: ['--experimental-strip-types'], signal: t.signal });
  return { ...f, before, root, takeId, child, selection };
}

for (const kind of ['image', 'video'] as const) for (const complete of [true, false]) {
  for (const read of ['direct', 'get']) for (const [slot, phase] of [
    [1, 'asset'], [3, 'asset'], [4, 'asset'], [4, 'before-save'], [4, 'canvas'],
  ] as const) {
    test([kind, 'history lookup SIGKILL', slot, phase, read, complete ? 'complete' : 'interrupted'].join(' '), async t => {
      const f = await replacement(t, kind, slot, complete);
      const keys = f.keys();
      const [code, signal] = await once(f.child(phase), 'exit');
      assert.equal(readFileSync(path.join(f.root, 'killed'), 'utf8'), phase);
      if (process.platform === 'win32') assert.notEqual(code, 0);
      else assert.equal(signal, 'SIGKILL');
      const onDisk = await f.selection();
      const restarted = f.child('resume', read);
      const exit = once(restarted, 'exit');
      const [message] = await Promise.race([once(restarted, 'message'), exit]);
      assert.equal(message, 'recovered');
      // Read storage directly. An HTTP canvas read here would repair a stuck status.
      const recovered = await f.selection();
      const lookupKeys = f.keys();
      const status = once(restarted, 'message');
      restarted.send('run');
      const [http] = await Promise.race([status, exit]);
      assert.deepEqual(await exit, [0, null]);
      assert.deepEqual(lookupKeys, keys);
      assert.equal(recovered.takeHistory?.filter(take => take.id === f.takeId).length, 1);
      assert.deepEqual(recovered.outputAssets, f.before.outputAssets);
      assert.equal(recovered.activeTakeIndex, f.before.activeTakeIndex);
      if (complete || slot < 4) {
        assert.deepEqual(f.keys(), keys);
        assert.deepEqual((await f.selection()).outputAssets, f.before.outputAssets);
        assert.equal(http, complete ? 200 : 409);
      } else {
        assert.equal(http, 200);
        const fresh = f.keys().slice(keys.length);
        const batchId = fresh[0]?.split('-b0-')[0];
        assert.ok(batchId && !keys.some(key => key?.startsWith(batchId)));
        assert.deepEqual(fresh, [0, 1, 2, 3].map(i => batchId + '-b' + i + '-r0'));
        assert.equal((await f.selection()).outputAssets?.length, 4);
      }
      assert.equal(recovered.status, f.before.status);
      assert.equal(recovered.errorMessage, f.before.errorMessage);
      assert.equal(recovered.lastJobId, f.before.lastJobId);
      assert.deepEqual(recovered.takeHistory?.slice(0, -1), f.before.takeHistory);
      for (const snapshot of [onDisk, recovered]) {
        assert.deepEqual({ ...snapshot, takeHistory: f.before.takeHistory }, f.before);
      }
    });
  }
}
