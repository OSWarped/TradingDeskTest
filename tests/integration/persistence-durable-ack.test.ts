import { compareUtcTimestamps } from '../../src/core/domain/utc-timestamp.js';
import {
  committedTerminal,
  knownLossTerminal,
  readRetainedSettlement,
  type RecoveryAction,
} from '../../src/infrastructure/persistence/recovery-action.js';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { SyntheticObservationQueue } from '../../src/infrastructure/persistence/observation-queue.js';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { PersistenceChildController } from '../../src/infrastructure/persistence/child-controller.js';
import { recoverySequence } from '../../src/infrastructure/persistence/recovery-inspection.js';
import { encodeRecoveryDelta } from '../../src/infrastructure/persistence/recovery-permit.js';
import type { Image } from '../../src/infrastructure/persistence/guarded-schema.js';
import {
  discloseWitness,
  validateReservationPlan,
  durableLossGroups,
} from '../../src/infrastructure/persistence/reservation-evidence.js';
import {
  compactDurablePlan,
  inspectDurable,
} from '../../src/infrastructure/persistence/durable-intent.js';
import {
  buildReceipt,
  parseDurableMessage,
  readLast,
  readReceipt,
  validateTerminalRows,
  lastSettlement,
  receiptIdentity,
  type DurableReceipt,
  encodeReceipt,
} from '../../src/infrastructure/persistence/durable-receipt.js';
import {
  type Effect,
  type ReadGuarded,
  sealPlan,
  hashDurableImage,
  referenceEffect,
  planObservations,
} from '../../src/infrastructure/persistence/effect-plan.js';
import {
  encodeDispatch,
  encodeObservation,
} from '../../src/infrastructure/persistence/observation-protocol.js';
import { normalizeFrame, decodeFrame } from '../../src/infrastructure/alpaca/stream-events.js';
import { loadMonitorConfig } from '../../src/config/monitor-config.js';
import { loadProviderConfig } from '../../src/config/provider-config.js';
import { withReceiptMonitorFixture } from '../../src/infrastructure/sqlite-monitor-store.js';
import { walRuntimePin } from '../../src/infrastructure/wal-runtime.js';
import {
  createWalSnapshot,
  migrateDisposableDeleteSnapshot,
  restoreWalSnapshot,
} from '../../src/infrastructure/persistence/wal-snapshot.js';
import { disposableWalStorage } from '../../src/config/wal-qualification-profile.js';

// WAL qualification children run on a fixed synthetic clock that follows every
// fixture timestamp. Without an explicit cutoff the persistence child derives
// retention from the wall clock, so fixture expiry would depend on the calendar.
const fixtureClock = '2026-12-06T00:00:00Z';
const retentionCutoffAt = (clock: string) =>
  new Date(Date.parse(clock) - disposableWalStorage.retentionDays * 86_400_000).toISOString();
const fixtureRetentionCutoff = retentionCutoffAt(fixtureClock);

const base = {
  id: 'row',
  identity: 'identity',
  sessionId: 'fixture',
  correlationId: 'fixture',
  provider: 'synthetic',
  feed: 'fixture',
  symbol: 'SPY',
  kind: 'quote',
  tape: 'A',
  observedAt: '2026-12-04T14:02:00Z',
  receivedAt: '2026-12-04T14:02:01Z',
  bid: '10',
  ask: '11',
  bidSize: '1',
  askSize: '1',
  bidExchange: 'V',
  askExchange: 'V',
  conditions: [],
};
const quote = (i: number) => ({
  ...base,
  id: 'row-' + String(i),
  identity: 'identity-' + String(i),
});
const actual = test.runIf(process.platform === 'win32' && process.version === walRuntimePin.node);
const fixture = () => mkdtempSync(join(realpathSync.native(tmpdir()), 'td-w01-w03d'));
const leaf = 'market-monitor.qualification.db';

async function idleActivation(cut?: 'REBASELINE_ACTIVATED', repeat = false, wal = false) {
  const dir = fixture();
  const { host, child, marker, data } = launch(
    dir,
    'duplicates',
    true,
    0,
    cut,
    [],
    'surviving',
    false,
    true,
    wal,
  );
  const trade = compactGapBatch(2, true).entries.find(({ item }) => item.kind === 'trade')?.item;
  if (trade?.kind !== 'trade') throw new Error('Missing trade');
  const symbol = trade.symbol;
  const terminate = async () => {
    const exited = once(child(), 'exit');
    expect(child().kill('SIGKILL')).toBe(true);
    await exited;
  };
  const confirmIdle = async (already = false) => {
    const last = state(dir).last;
    if (!last) throw new Error('Missing idle settlement');
    const prior = host.observationStatus;
    const epoch = host.hostRecoveryAccounting?.epoch.id;
    if (!epoch) throw new Error('Missing epoch');
    await inspectReplacement(host);
    const action = { ...last, kind: 'RECONCILE', authorization: randomUUID() } as const;
    const mismatched = await recoveryReply(host, {
      kind: 'RECONCILE',
      authorization: randomUUID(),
      generation: last.generation,
      sequence: last.sequence,
      digest: last.digest,
      count: last.count,
      bytes: last.bytes,
      binding: last.binding,
      receipt: last.receipt,
      seal: '0'.repeat(64),
    });
    expect(host.reconcileHostAccounting(epoch, mismatched)).toBe('REFUSED');
    const reply = await recoveryReply(host, {
      kind: action.kind,
      authorization: action.authorization,
      generation: action.generation,
      sequence: action.sequence,
      digest: action.digest,
      count: action.count,
      bytes: action.bytes,
      binding: action.binding,
      receipt: action.receipt,
      seal: action.seal,
    });
    expect(host.reconcileHostAccounting(randomUUID(), reply)).toBe('REFUSED');
    expect(host.reconcileHostAccounting(epoch, { ...reply })).toBe('REFUSED');
    const start = performance.now();
    expect(host.reconcileHostAccounting(epoch, reply)).toBe(
      already ? 'ALREADY_RECONCILED' : 'RECONCILED',
    );
    const accountingMs = performance.now() - start;
    expect(host.reconcileHostAccounting(epoch, reply)).toBe('ALREADY_RECONCILED');
    const fields = [
      'admitted',
      'durableAcknowledged',
      'durableInserted',
      'durableDuplicates',
      'durableKnownLoss',
      'uncertain',
      'abandoned',
    ] as const;
    for (const field of fields) expect(host.observationStatus[field]).toBe(prior[field]);
    expect(prior.admitted).toBe(prior.durableAcknowledged + prior.abandoned);
    return { last, accountingMs };
  };
  try {
    await start(host);
    observe(host, {
      ...trade,
      observedAt: '2026-12-04T14:03:00Z',
      receivedAt: '2026-12-04T14:03:01Z',
    });
    await waitSettled(host, 1n);
    await terminate();
    const { last, accountingMs } = await confirmIdle();
    const first = {
      operation: randomUUID(),
      authorization: randomUUID(),
      generation: last.generation,
      watermark: 1,
      terminal: last.seal,
      prior: 'fixture',
      session: randomUUID(),
      at: '2026-12-04T14:10:00Z',
      symbols: [symbol],
    };
    const rebaseline = async (command: typeof first) => {
      expect(host.requestRebaseline(command)).toBe(true);
      await until(
        () => host.rebaselineConfirmation?.result === 'COMPLETE' || host.state === 'FAILED',
      );
      expect(host.state, host.failure).toBe('READY');
      expect(host.rebaselineConfirmation?.result).toBe('COMPLETE');
      expect(host.observationStatus.durablePinned).toBe(false);
    };
    if (cut) {
      expect(host.requestRebaseline(first)).toBe(true);
      await until(() => existsSync(marker) || host.state === 'FAILED');
      expect(host.rebaselineConfirmation).toBeUndefined();
    } else await rebaseline(first);
    let active = first;
    if (cut || repeat) {
      await terminate();
      if (cut) rmSync(marker);
      await confirmIdle(Boolean(cut));
      expect(host.requestRebaseline({ ...first, authorization: randomUUID() })).toBe(true);
      await until(() => !host.awaitingExit);
      expect(host.failure).toBe('DATABASE_REJECTED');
      await confirmIdle(true);
      active = {
        ...first,
        operation: randomUUID(),
        authorization: randomUUID(),
        prior: first.session,
        session: randomUUID(),
        at: '2026-12-04T14:20:00Z',
      };
      await rebaseline(active);
    }
    const event = {
      ...trade,
      id: 'r5-between',
      identity: 'r5-between',
      tradeId: 'r5-between',
      sessionId: active.session,
      observedAt: '2026-12-04T14:12:00Z',
      receivedAt: '2026-12-04T14:12:01Z',
    };
    observe(host, event);
    await waitSettled(host, 2n);
    const query = (sql: string) => {
      const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
      try {
        return { ...db.prepare(sql).get() };
      } finally {
        db.close();
      }
    };
    expect(state(dir)).toMatchObject({ generation: last.generation, watermark: 2 });
    if (cut || repeat) {
      expect(query("SELECT eligibility FROM observations WHERE id='r5-between'")).toEqual({
        eligibility: 'HISTORY_ONLY',
      });
      expect(query("SELECT resumed FROM gaps WHERE kind='trade' AND symbol='S0'")).toEqual({
        resumed: null,
      });
      expect(query("SELECT uncertain FROM latest WHERE kind='trade'")).toEqual({ uncertain: 1 });
      expect(query('SELECT armed FROM condition_state')).toEqual({ armed: 0 });
      expect(query('SELECT count(*) AS n FROM conditions')).toEqual({ n: 0 });
      observe(host, {
        ...event,
        id: 'r5-fresh',
        identity: 'r5-fresh',
        tradeId: 'r5-fresh',
        observedAt: '2026-12-04T14:22:00Z',
        receivedAt: '2026-12-04T14:22:01Z',
      });
      await waitSettled(host, 3n);
      expect(
        query("SELECT recovery_boundary FROM gaps WHERE kind='trade' AND symbol='S0'"),
      ).toEqual({
        recovery_boundary: '2026-12-04T14:21:00.000000000Z',
      });
      expect(query('SELECT armed FROM condition_state')).toEqual({ armed: 1 });
      expect(query('SELECT count(*) AS n FROM conditions')).toEqual({ n: 0 });
      await terminate();
      const { last: advanced } = await confirmIdle();
      const third = {
        ...active,
        operation: randomUUID(),
        authorization: randomUUID(),
        prior: active.session,
        session: randomUUID(),
        at: '2026-12-04T14:30:00Z',
        watermark: 3,
        terminal: advanced.seal,
      };
      await rebaseline(third);
      if (repeat) {
        await terminate();
        await confirmIdle();
        await rebaseline({
          ...third,
          operation: randomUUID(),
          authorization: randomUUID(),
          prior: third.session,
          session: randomUUID(),
          at: '2026-12-04T14:40:00Z',
        });
        expect(state(dir)).toMatchObject({ generation: last.generation, watermark: 3 });
      }
    }
    console.info(
      'W04C-R5 idle accounting',
      accountingMs,
      'ms',
      query('SELECT length(CAST(body AS BLOB)) AS checkpointBytes FROM rebaseline_checkpoint'),
      readFileSync(data, 'utf8')
        .split('\n')
        .filter((line) => line.includes('"activationMs"'))
        .at(-1),
    );
  } finally {
    if (host.awaitingExit) await stop(host);
    rmSync(dir, { recursive: true });
  }
}

actual(
  'W04C-R5 reconciles a fully confirmed idle writer with zero counter changes',
  () => idleActivation(),
  25000,
);
actual(
  'W04C-R5 refuses reactivation after activation confirmation is lost',
  () => idleActivation('REBASELINE_ACTIVATED'),
  35000,
);
actual(
  'W04C-R5 combines idle resumption with repeated interruption at the same watermark',
  () => idleActivation(undefined, true),
  35000,
);
type Mode =
  | 'normal'
  | 'drop-ack'
  | 'drop-confirm'
  | 'drop-authorization'
  | 'duplicates'
  | 'receipt-invalid'
  | 'receipt-missing'
  | 'settlement-rollback'
  | 'BEFORE_RESERVATION'
  | 'IN_RESERVATION'
  | 'RESERVED'
  | 'IN_FENCE'
  | 'EXECUTING'
  | 'IN_EFFECTS'
  | 'RECEIPT_VALIDATED'
  | 'EFFECTS'
  | 'IN_SETTLEMENT'
  | 'IN_WAL_MAINTENANCE'
  | 'SETTLED'
  | 'disarm'
  | 'stale-confirm';

function launch(
  directory: string,
  mode: Mode = 'normal',
  seed = false,
  history = 0,
  recoveryCut?: string,
  extraSeed: readonly Effect[] = [],
  accountingRecoveryQualification?: 'surviving' | 'whole-host',
  compactGapQualification = false,
  combinedEvidenceQualification = false,
  walQualification = false,
  walMaintenanceCutoff: string = fixtureRetentionCutoff,
  walPressure = false,
  walQualificationRoot?: string,
) {
  const addon = process.env.TD_QUALIFICATION_OWNER_ADDON;
  if (!addon) throw new Error('Missing qualification addon');
  const marker = join(directory, 'barrier');
  const data = join(directory, 'samples');
  const seedFile = join(directory, 'recovery-seed.json');
  writeFileSync(seedFile, JSON.stringify(extraSeed));
  const frames: { type: string; receipt?: DurableReceipt }[] = [];
  const executable = process.execPath;
  const source = `
import { runPersistenceChild } from ${JSON.stringify(new URL('../../dist/infrastructure/persistence/child-entry.js', import.meta.url).href)};
import { appendFileSync,writeFileSync,statSync,readFileSync,existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { encodeObservation } from ${JSON.stringify(new URL('../../dist/infrastructure/persistence/observation-protocol.js', import.meta.url).href)};
const history=${String(history)};
const base=${JSON.stringify(base)};
const mode=${JSON.stringify(mode)};
const recoveryCut=${JSON.stringify(recoveryCut)};
const recovering=['recovery','wal-recovery'].includes(process.argv.at(-1));
const seed=${String(seed)};
const path=${JSON.stringify(data)};
const write=process.stdout.write.bind(process.stdout);
let dropped=false,damage=false,sample,commits=[],preparations=0,measurement=false,validationStarted,settlementStarted,recoveryStart,recoveryTerminal,journalBytes,preflightAt,permitBytes=0,mutations=0,mutationMs=0,initialBytes,journalRows=0,journalLogicalBytes=0;
let checkpointAt,lastProgressAt,completeAt,activationStarted,chunks=0,chunkMs=0,checkpointCommitMs;
const recoveryDb=${JSON.stringify(join(directory, leaf))};
const nativePrepare=DatabaseSync.prototype.prepare,nativeExec=DatabaseSync.prototype.exec;
DatabaseSync.prototype.prepare=function(sql){
  if(measurement)preparations++;
  const statement=nativePrepare.call(this,sql);
  if(recovering && sql.startsWith('INSERT INTO guard_permit')){
    const run=statement.run.bind(statement);
    statement.run=(...args)=>{
      if(args.length===13){
        permitBytes=Math.max(permitBytes,Buffer.byteLength(args[7]??'')+Buffer.byteLength(args[8]??''));
        mutations++;
      }
      return run(...args);
    };
  }
  if(recovering && /^(INSERT INTO|UPDATE) (gaps|latest|condition_state|observation_losses)[( ]/.test(sql)){
    const run=statement.run.bind(statement);
    statement.run=(...args)=>{
      const start=performance.now();
      try{return run(...args);}finally{mutationMs+=performance.now()-start;}
    };
  }
  if (recovering && recoveryCut?.startsWith('CORRUPT_')) {
    const run=statement.run.bind(statement);
    if (sql.startsWith('UPDATE gaps SET') && recoveryCut==='CORRUPT_NEW') {
      statement.run=(...args)=>{args[5]='unauthorized reason';return run(...args);};
    }
    if (sql.startsWith('INSERT INTO guard_permit') && recoveryCut==='CORRUPT_OLD') {
      statement.run=(...args)=>{
        if(args[4]==='gaps' && args[5]==='UPDATE'){
          const prior=JSON.parse(args[7]);prior[5]='wrong preimage';args[7]=JSON.stringify(prior);
        }
        return run(...args);
      };
    }
  }
  if((mode==='receipt-invalid'||mode==='receipt-missing') && sql.includes('FROM durable_receipt WHERE slot=1')){
    const get=statement.get.bind(statement);
    statement.get=()=>{
      const row=get();
      if(!row||!damage)return row;
      if(mode==='receipt-missing')return undefined;
      const parsed=JSON.parse(row.body);
      parsed.counters.inserted=0;parsed.counters.prior=parsed.count;parsed.counters.history=0;parsed.counters.eligible=0;parsed.counters.latest=null;
      row.body=JSON.stringify(parsed);
      return row;
    };
  }
  return statement;
};
DatabaseSync.prototype.exec=function(sql){
  const start=performance.now();
  if(measurement && mutations && sql.startsWith('DELETE FROM durable_input;')){
    const row=nativePrepare.call(this,'SELECT count(*) AS n, sum(length(tx)+length(table_name)+length(op)+length(key_hash)+coalesce(length(prior_hash),0)+coalesce(length(next_hash),0)) AS bytes FROM guard_journal').get();
    journalRows=row.n;journalLogicalBytes=row.bytes;
  }
  try{return nativeExec.call(this,sql)}finally{if(measurement&&sql==='COMMIT')commits.push(performance.now()-start);}
};
process.stdout.write=(chunk,...args)=>{
  if(typeof chunk==='string'&&chunk.startsWith('#')){
    const body=JSON.parse(chunk.slice(1));
    if(body.kind==='SETTLED'&&mode==='stale-confirm'){
      const bad={...body,seal:'0'.repeat(64)};
      return write('#'+JSON.stringify(bad)+'\\n',...args);
    }
    if(!dropped && ((mode==='drop-ack'&&body.kind==='ACK')||(mode==='drop-confirm'&&body.kind==='SETTLED'))){
      dropped=true;
      if(typeof args.at(-1)==='function') queueMicrotask(()=>args.at(-1)());
      return true;
    }
    if(mode==='duplicates')return write(chunk+chunk,...args);
  }
  if(mode==='duplicates'&&typeof chunk==='string'&&chunk.startsWith('!{"kind":"REBASELINED"'))
    return write(chunk+chunk,...args);
  return write(chunk,...args);
};
const insert=(table,after)=>({table,after,operation:'INSERT',input:null,before:null});
const ready='2026-12-04T14:00:00.000000000Z';
await runPersistenceChild(process.argv.slice(1),undefined,{
  ...(seed ? {
    durableBootstrap(apply){apply([insert('sessions',['fixture',ready,ready,null,null]),
      insert('gaps',[1,'SPY','trade',ready,null,'disconnected','disconnected',ready,null,null,1])]);
      for(let start=0;start<history;start+=50){
        const rows=[];
        for(let i=start;i<Math.min(start+50,history);i++){
          const item={...base,id:'prior-'+i,identity:'prior-identity-'+i};
          rows.push(insert('observations',[item.id,item.identity,item.symbol,item.kind,item.observedAt,
            item.receivedAt,encodeObservation(item),'STATE_ELIGIBLE','CURRENT_SESSION_ELIGIBLE',1]));
        }
        apply(rows);
      }
      const extra = JSON.parse(readFileSync(${JSON.stringify(seedFile)},'utf8'));
      for(let i=0;i<extra.length;i+=50)apply(extra.slice(i,i+50));
    },
    durableCondition:{symbol:${JSON.stringify(compactGapQualification || combinedEvidenceQualification ? 'S0' : 'SPY')},threshold:'11'},
  }:{}),
  durableMeasured(metrics){sample=metrics},
  walMaintenanceCutoff:${JSON.stringify(walMaintenanceCutoff)},
  walPressure:${String(walPressure)},
  durableBarrier(phase){
    if(phase==='REBASELINE_COMPLETE')activationStarted=performance.now();
    if(phase==='REBASELINE_ACTIVATED')appendFileSync(path,JSON.stringify({activationMs:performance.now()-activationStarted})+String.fromCharCode(10));
    if(phase==='IN_REBASELINE_CHECKPOINT')checkpointAt=performance.now();
    if(phase==='REBASELINE_CHECKPOINT'){
      lastProgressAt=performance.now();checkpointCommitMs=checkpointAt===undefined?undefined:lastProgressAt-checkpointAt;
    }
    if(phase==='REBASELINE_CHUNK'){
      const now=performance.now();chunkMs+=now-lastProgressAt;lastProgressAt=now;chunks++;
    }
    if(phase==='IN_REBASELINE_COMPLETION')completeAt=performance.now();
    if(phase==='REBASELINE_COMPLETE')appendFileSync(path,JSON.stringify({stage:'rebaseline',
      checkpointCommitMs,chunks,chunkMs,
      finalEffectsAndVerificationMs:completeAt===undefined?undefined:completeAt-lastProgressAt,
      completionCommitMs:completeAt===undefined?undefined:performance.now()-completeAt,
      mainFileBytes:statSync(recoveryDb).size,childRss:process.memoryUsage.rss()
    })+String.fromCharCode(10));
    if(phase==='BEFORE_RECOVERY'){recoveryStart=performance.now();measurement=true;commits=[];preparations=0;initialBytes=statSync(recoveryDb).size;permitBytes=0;mutations=0;mutationMs=0;}
    if(phase==='PREFLIGHT_KNOWN_LOSS')preflightAt=performance.now();
    if(phase==='IN_COMMITTED_RECOVERY'||phase==='IN_KNOWN_LOSS_SETTLEMENT'){
      recoveryTerminal=performance.now();
      journalBytes=statSync(recoveryDb+'-journal',{throwIfNoEntry:false})?.size??0;
    }
    if(phase==='COMMITTED_RECOVERY'||phase==='KNOWN_LOSS_COMMITTED'){
      appendFileSync(path,JSON.stringify({
        revalidationAndSettlementMs:recoveryTerminal-recoveryStart,commitMs:commits[0],
        ...(mutations ? { throughPreflightMs:preflightAt-recoveryStart, streamingAndTerminalMs:recoveryTerminal-preflightAt, mutationMs, permitBytes, journalRows, journalLogicalBytes, mainGrowth:statSync(recoveryDb).size-initialBytes } : {}),
        actionChildMs:performance.now()-recoveryStart,journalBytes,preparedNew:preparations,childRss:process.memoryUsage.rss(),
      })+'\\n');
      measurement=false;
    }
    if(phase==='BEFORE_RESERVATION'){measurement=true;commits=[];preparations=0;}
    if(phase==='EFFECTS'){validationStarted=performance.now();damage=true;}
    if(phase==='RECEIPT_VALIDATED') sample.receiptValidationMs=performance.now()-validationStarted;
    if(phase==='BEFORE_SETTLEMENT')settlementStarted=performance.now();
    if(phase==='SETTLED'){
      sample.settlementMs=performance.now()-settlementStarted;
      appendFileSync(path,JSON.stringify({...sample,commits,preparations,childRss:process.memoryUsage.rss()})+'\\n');
      measurement=false;
    }
    if(phase==='IN_SETTLEMENT'&&mode==='settlement-rollback')throw new Error('test rollback');
    if(phase!==(recovering?recoveryCut:mode))return;
    if(recovering && (phase.includes('KNOWN_LOSS')||phase.includes('REBASELINE')) || recovering && phase==='BEFORE_RECOVERY' && mode==='RESERVED'){
      const consumed=${JSON.stringify(marker)}+'.consumed';
      if(existsSync(consumed))return;
      writeFileSync(consumed,phase);
    }
    writeFileSync(${JSON.stringify(marker)},phase);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);
  },
});
`;
  let processChild: ChildProcessWithoutNullStreams | undefined;
  const host = new PersistenceChildController(
    {
      directory,
      executable,
      addon,
      settlementQualification: true,
      compactGapQualification,
      combinedEvidenceQualification,
      walQualification,
      ...(walQualificationRoot === undefined ? {} : { walQualificationRoot }),
      ...(accountingRecoveryQualification ? { accountingRecoveryQualification } : {}),
    },
    () => undefined,
    {
      launch(spec) {
        processChild = spawn(
          spec.executable,
          ['--input-type=module', '--eval', source, '--', ...spec.args],
          { cwd: spec.cwd, env: spec.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
        );
        if (mode === 'drop-authorization') {
          const stream = processChild.stdin;
          const write = stream.write.bind(stream);
          let dropped = false;
          type Callback = (error?: Error | null) => void;
          stream.write = (
            chunk: unknown,
            encoding?: BufferEncoding | Callback,
            callback?: Callback,
          ) => {
            if (!dropped && typeof chunk === 'string' && chunk.startsWith('#{"kind":"SETTLE"')) {
              dropped = true;
              const complete = typeof encoding === 'function' ? encoding : callback;
              if (complete)
                queueMicrotask(() => {
                  complete();
                });
              return true;
            }
            return typeof encoding === 'string'
              ? write(chunk, encoding, callback)
              : write(chunk, encoding);
          };
        }
        let remaining = '';
        processChild.stdout.on('data', (chunk: Buffer) => {
          remaining += chunk.toString();
          const chunks = remaining.split('\n');
          remaining = chunks.pop() ?? '';
          for (const line of chunks)
            if (line.startsWith('#')) {
              const decoded = parseDurableMessage(line.slice(1));
              frames.push({
                type: decoded.kind,
                ...(decoded.kind === 'ACK' ? { receipt: decoded.receipt } : {}),
              });
            }
        });
        return processChild;
      },
      schedule(fn, ms) {
        const handle = setTimeout(fn, ms);
        return () => {
          clearTimeout(handle);
        };
      },
    },
  );
  return {
    host,
    marker,
    data,
    frames,
    child: () => {
      if (!processChild) throw new Error('Missing child');
      return processChild;
    },
  };
}
async function until(check: () => boolean) {
  const until = performance.now() + 14000;
  while (!check()) {
    if (performance.now() > until) throw new Error('Fixture deadline');
    await delay(5);
  }
}
async function start(host: PersistenceChildController) {
  expect(host.start()).toBe(true);
  await until(() => host.state === 'READY' || host.state === 'FAILED');
  expect(host.state, host.failure).toBe('READY');
}
async function stop(host: PersistenceChildController) {
  host.stop();
  await until(() => !host.awaitingExit);
}
function state(directory: string) {
  const db = new DatabaseSync(join(directory, leaf), { readOnly: true });
  try {
    const prepare = db.prepare.bind(db);
    const slot = inspectDurable(prepare, true);
    const last = prepare('SELECT body FROM durable_last WHERE slot=1').get()?.body;
    const receipt = prepare('SELECT body FROM durable_receipt WHERE slot=1').get()?.body;
    const count = (table: string) => prepare('SELECT count(*) AS n FROM ' + table).get()?.n;
    return {
      ...slot,
      last: last === undefined ? undefined : readLast(last),
      receipt: receipt === undefined ? undefined : readReceipt(receipt),
      observations: count('observations'),
      catalog: count('guard_catalog'),
      journal: count('guard_journal'),
      chunks: count('durable_input'),
      losses: count('observation_losses'),
      pageCount: prepare('PRAGMA page_count').get()?.page_count,
    };
  } finally {
    db.close();
  }
}
async function waitSettled(host: PersistenceChildController, count: bigint) {
  await until(() => {
    const s = host.observationStatus;
    return host.state === 'FAILED' || (s.durableAcknowledged === count && !s.pendingSettlement);
  });
  expect(host.state, host.failure).toBe('READY');
}
function observe(host: PersistenceChildController, input: unknown) {
  expect(host.admitObservation(input)).toBe('ACCEPTED');
}
function conserve(host: PersistenceChildController) {
  const s = host.observationStatus;
  expect(s.admitted).toBe(
    BigInt(s.queued + s.forming + s.inFlight + s.childReceived) +
      s.uncertain +
      s.abandoned +
      s.rejectedDispatch +
      s.syntheticCompleted +
      s.durableAcknowledged,
  );
}

test('W03D validates indexed terminal and untouched evidence against the original attributed plan', () => {
  const encoded = encodeObservation(base);
  const row = [
    'row',
    'identity',
    'SPY',
    'quote',
    base.observedAt,
    base.receivedAt,
    encoded,
    'HISTORY_ONLY',
    'SESSION_NOT_CURRENT',
    1,
  ];
  const effects = [
    { table: 'observations', operation: 'INSERT', input: 0, before: null, after: row },
  ] as const;
  expect(() => {
    validateTerminalRows(effects, [], () => row);
  }).not.toThrow();
  for (const column of [0, 4, 5, 7, 8]) {
    const modified = row.slice();
    modified[column] = 'contradiction';
    expect(() => {
      validateTerminalRows(effects, [], () => modified);
    }).toThrow('DURABLE_RECEIPT_POSTIMAGE');
  }
  for (const table of [
    'latest',
    'gaps',
    'conditions',
    'sessions',
    'condition_state',
    'observations',
  ] as const) {
    const witnessed = ['original'];
    const digest = hashDurableImage(
      table,
      table === 'latest' ? ['SPY', 'quote', base.observedAt, encoded, 0] : witnessed,
    );
    expect(() => {
      validateTerminalRows([], [[table, 'key', ['key'], digest, witnessed]], () => null);
    }).toThrow('DURABLE_RECEIPT_HISTORICAL');
  }
  expect(() => {
    validateTerminalRows([], [['conditions', 'originator', ['row'], null, null]], () => [
      'unexpected',
    ]);
  }).toThrow('DURABLE_RECEIPT_HISTORICAL');
});

test('W03D rejects unsupported contradictory and out of order terminal protocol messages', () => {
  const queue = new SyntheticObservationQueue();
  const generation = randomUUID();
  const hash = 'a'.repeat(64);
  expect(queue.admit(base, () => true)).toBe('ACCEPTED');
  queue.dispatch(process.pid, generation);
  const inputDigest = encodeObservation(base);
  const { identity } = encodeDispatch(process.pid, generation, 1, [inputDigest]);
  const { sequence, digest, count, bytes } = identity;
  const receipt: DurableReceipt = {
    generation,
    sequence,
    digest,
    count,
    bytes,
    v: 1,
    schema: 5,
    evidenceVersion: 3,
    batch: randomUUID(),
    binding: hash,
    seal: hash,
    fence: hash,
    tx: randomUUID(),
    effect: hash,
    epoch: 1,
    counters: {
      inserted: 1,
      prior: 0,
      duplicate: 0,
      quote: 1,
      trade: 0,
      eligible: 0,
      history: 1,
      late: 0,
      advanced: 0,
      gaps: 0,
      conditions: 0,
      loss: 0,
      latest: base.observedAt,
    },
  };
  expect(() => {
    queue.acknowledge(receipt);
  }).toThrow();
  queue.receive({ ...identity, type: 'BATCH_RECEIVED', decodeUs: 0, rss: 1 });
  const wireReceipt = receipt;
  const good = {
    kind: 'ACK',
    pid: 1,
    receipt: wireReceipt,
    receiptHash: receiptIdentity(wireReceipt).receipt,
  };
  expect(parseDurableMessage(JSON.stringify(good))).toEqual(good);
  expect(() => {
    parseDurableMessage(JSON.stringify({ ...good, receiptHash: '0'.repeat(64) }));
  }).toThrow();
  expect(() => {
    parseDurableMessage(JSON.stringify({ ...good, receipt: { ...wireReceipt, schema: 4 } }));
  }).toThrow();
  expect(() => {
    queue.acknowledge({ ...wireReceipt, generation: randomUUID() });
  }).toThrow();
  expect(() => {
    queue.acknowledge({ ...wireReceipt, sequence: 2 });
  }).toThrow();
  expect(queue.acknowledge(wireReceipt)).toBe('ACKNOWLEDGED');
  const pending = lastSettlement(wireReceipt);
  expect(() => {
    queue.confirm(pending, pending.seal, false);
  }).toThrow();
  expect(() => {
    queue.confirm(pending, '0'.repeat(64), true);
  }).toThrow();
  expect(queue.acknowledge(wireReceipt)).toBe('DUPLICATE');
  expect(queue.confirm(pending, pending.seal, true)).toBe(true);
  expect(queue.confirm(pending, pending.seal, true)).toBe(false);
  expect(queue.status()).toMatchObject({
    durableAcknowledged: 1n,
    durableInserted: 1n,
    uncertain: 0n,
  });
});

actual(
  'W03D acknowledges exact counts once and settles sequential batches before releasing the slot',
  async () => {
    const directory = fixture();
    const { host, frames } = launch(directory, 'duplicates');
    try {
      await start(host);
      observe(host, quote(1));
      observe(host, quote(1));
      observe(host, quote(2));
      await waitSettled(host, 3n);
      observe(host, quote(1));
      observe(host, quote(3));
      await waitSettled(host, 5n);
      conserve(host);
      expect(host.observationStatus).toMatchObject({
        durableAcknowledged: 5n,
        durableInserted: 3n,
        syntheticCompleted: 0n,
        uncertain: 0n,
      });
      expect(frames.filter((f) => f.type === 'ACK').map((f) => f.receipt)).toMatchObject([
        { sequence: 1, counters: { inserted: 2, duplicate: 1, prior: 0 } },
        { sequence: 1 },
        { sequence: 2, counters: { inserted: 1, duplicate: 0, prior: 1 } },
        { sequence: 2 },
      ]);
      observe(host, quote(1));
      await waitSettled(host, 6n);
      expect(frames.filter((f) => f.type === 'ACK').at(-1)?.receipt).toMatchObject({
        sequence: 3,
        epoch: 2,
        counters: { inserted: 0, prior: 1 },
      });
      conserve(host);
      await stop(host);
      expect(host.state).toBe('STOPPED');
      expect(state(directory)).toMatchObject({
        watermark: 3,
        coveredEpoch: 2,
        intent: null,
        receipt: undefined,
        last: { sequence: 3, count: 1 },
        observations: 3,
        catalog: 3,
        journal: 0,
        chunks: 0,
        losses: 0,
      });
      const replacement = launch(directory, 'disarm');
      await start(replacement.host);
      expect(replacement.host.observationStatus.durablePinned).toBe(true);
      expect(replacement.host.admitObservation(quote(4))).toBe('UNAVAILABLE');
      await stop(replacement.host);
    } finally {
      if (host.awaitingExit) await stop(host);
      rmSync(directory, { recursive: true });
    }
  },
  20_000,
);

actual(
  'W03D retries lost acknowledgement and confirmation on the live process without replay',
  async () => {
    for (const mode of ['drop-ack', 'drop-confirm', 'drop-authorization'] as const) {
      const directory = fixture();
      const { host } = launch(directory, mode);
      try {
        await start(host);
        observe(host, quote(1));
        if (mode === 'drop-confirm') {
          await until(() => host.observationStatus.pendingSettlement !== undefined);
          expect(host.observationStatus).toMatchObject({
            durableAcknowledged: 1n,
            childReceived: 0,
          });
          observe(host, quote(2));
          expect(host.observationStatus.queued).toBe(1);
        }
        await waitSettled(host, mode === 'drop-confirm' ? 2n : 1n);
        conserve(host);
        await stop(host);
        const n = mode === 'drop-confirm' ? 2 : 1;
        expect(state(directory)).toMatchObject({
          watermark: n,
          observations: n,
          intent: null,
          journal: 0,
          chunks: 0,
          last: { sequence: n },
        });
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(directory, { recursive: true });
      }
    }
  },
  20_000,
);

actual(
  'W03D preserves evidence and accounting on invalid receipt and failed or contradictory settlement',
  async () => {
    for (const mode of [
      'receipt-invalid',
      'receipt-missing',
      'settlement-rollback',
      'stale-confirm',
    ] as const) {
      const directory = fixture();
      const { host } = launch(directory, mode);
      try {
        await start(host);
        observe(host, quote(1));
        await until(() => !host.awaitingExit);
        expect(host.state).toBe('FAILED');
        conserve(host);
        const stored = state(directory);
        if (mode === 'receipt-invalid' || mode === 'receipt-missing') {
          expect(host.observationStatus).toMatchObject({ durableAcknowledged: 0n, uncertain: 1n });
          expect(host.failure).toBe('DATABASE_REJECTED');
        } else {
          expect(host.observationStatus).toMatchObject({
            durableAcknowledged: 1n,
            uncertain: 0n,
            pendingSettlement: { sequence: 1 },
          });
        }
        if (mode === 'stale-confirm') {
          expect(host.failure).toBe('PROTOCOL_REJECTED');
          expect(stored).toMatchObject({ watermark: 1, intent: null, journal: 0, chunks: 0 });
        } else {
          expect(stored).toMatchObject({
            watermark: 0,
            intent: { phase: 'EFFECTS' },
            receipt: { sequence: 1 },
            journal: 1,
            chunks: 1,
            last: undefined,
          });
        }
        expect(stored.observations).toBe(1);
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(directory, { recursive: true });
      }
    }
  },
  20_000,
);

actual(
  'W03D process cuts preserve committed receipt and atomic settlement boundaries',
  async () => {
    for (const mode of ['EFFECTS', 'IN_SETTLEMENT', 'SETTLED'] as const) {
      const directory = fixture();
      const child = launch(directory, mode);
      const { host } = child;
      try {
        await start(host);
        observe(host, quote(1));
        await until(() => existsSync(child.marker) || !host.awaitingExit);
        expect(existsSync(child.marker), host.failure).toBe(true);
        host.stop();
        expect(host.state).toBe('STOPPING');
        expect(host.admitObservation(quote(2))).toBe('UNAVAILABLE');
        const exit = once(child.child(), 'exit');
        expect(child.child().kill('SIGKILL')).toBe(true);
        expect(await exit).toEqual([null, 'SIGKILL']);
        await until(() => !host.awaitingExit);
        conserve(host);
        const before = state(directory);
        expect(before.observations).toBe(1);
        if (mode === 'SETTLED')
          expect(before).toMatchObject({
            watermark: 1,
            intent: null,
            receipt: undefined,
            last: { sequence: 1 },
            journal: 0,
            chunks: 0,
          });
        else
          expect(before).toMatchObject({
            watermark: 0,
            intent: { phase: 'EFFECTS' },
            receipt: { sequence: 1 },
            last: undefined,
            journal: 1,
            chunks: 1,
          });
        if (mode === 'EFFECTS')
          expect(host.observationStatus).toMatchObject({ uncertain: 1n, durableAcknowledged: 0n });
        else
          expect(host.observationStatus).toMatchObject({
            uncertain: 0n,
            durableAcknowledged: 1n,
            pendingSettlement: { sequence: 1 },
          });
        const replacement = launch(directory, 'disarm');
        await start(replacement.host);
        expect(replacement.host.admitObservation(quote(2))).toBe('UNAVAILABLE');
        await stop(replacement.host);
        expect(state(directory)).toEqual(before);
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(directory, { recursive: true });
      }
    }
  },
  25_000,
);

actual(
  'W03D settled outcomes match the disposable reference for gap condition and duplicate effects',
  async () => {
    const directory = fixture();
    const { host, frames } = launch(directory, 'normal', true);
    const ready = '2026-12-04T14:00:00.000000000Z';
    const items = normalizeFrame(
      decodeFrame(
        '[{"T":"t","S":"SPY","i":1,"x":"V","p":10,"s":1,"c":[],"z":"B","t":"2026-12-04T14:02:00Z"},{"T":"t","S":"SPY","i":2,"x":"V","p":12,"s":1,"c":[],"z":"B","t":"2026-12-04T14:02:01Z"}]',
      ),
      new Set(['SPY']),
      'fixture',
      '2026-12-04T14:02:02Z',
    ).observations;
    const first = items[0];
    if (!first) throw new Error('Missing normalized observation');
    const batch = [...items, first];
    const config = {
      ...loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_SYMBOLS: 'SPY' }),
      condition: { symbol: 'SPY', threshold: '11' },
    };
    try {
      await start(host);
      for (const item of batch) observe(host, item);
      await waitSettled(host, 3n);
      expect(frames[0]?.receipt).toMatchObject({
        counters: { inserted: 2, duplicate: 1, prior: 0, conditions: 1, gaps: 1, advanced: 2 },
      });
      await stop(host);
      await withReceiptMonitorFixture(
        config,
        ({ path, reopen }) => {
          const reference = reopen();
          reference.sessionStarted('fixture', ready);
          reference.sessionReady('fixture', ready);
          reference.invalidate(['SPY'], 'disconnected', ready, 'trade', undefined);
          const ref = reference.receiptFixture;
          if (!ref) throw new Error('Missing reference');
          const generation = ref.activate();
          const intent = ref.reserve(generation, 1, batch);
          expect(ref.commit(generation, 1, batch)).toMatchObject({
            accepted: 2,
            duplicates: 1,
            conditions: 1,
          });
          ref.settle(intent);
          const a = new DatabaseSync(path, { readOnly: true });
          const b = new DatabaseSync(join(directory, leaf), { readOnly: true });
          try {
            for (const sql of [
              'SELECT id,identity,symbol,kind,observed,received,eligibility,eligibility_reason,eligibility_policy_version FROM observations ORDER BY id',
              "SELECT symbol,kind,resumed,recovered_session,recovery_boundary FROM gaps WHERE kind='trade'",
              'SELECT trigger_id,detected,symbol,direction FROM conditions',
              'SELECT symbol,kind,observed,uncertain FROM latest',
            ])
              expect(b.prepare(sql).all()).toEqual(a.prepare(sql).all());
            expect(a.prepare('SELECT settled FROM wal_generation').get()?.settled).toBe(1);
            expect(state(directory)).toMatchObject({
              watermark: 1,
              intent: null,
              journal: 0,
              chunks: 0,
              last: { sequence: 1 },
              receipt: undefined,
            });
          } finally {
            a.close();
            b.close();
          }
        },
        () => ready,
      );
      if (process.env.TD_W03D_MEASURE === '1') await measure();
    } finally {
      if (host.awaitingExit) await stop(host);
      rmSync(directory, { recursive: true });
    }
  },
  60_000,
);

async function measure() {
  for (const paced of [false, true]) {
    const directory = fixture();
    const { host, data, frames } = launch(directory, 'normal', true);
    const lag = monitorEventLoopDelay({ resolution: 10 });
    const cycles: unknown[] = [];
    try {
      await start(host);
      const initialPages = state(directory).pageCount;
      lag.enable();
      const started = performance.now();
      const count = paced ? 240 : 300;
      let pending = 0n;
      let last = -1n;
      const sampler = setInterval(() => {
        const status = host.observationStatus;
        const n = status.durableAcknowledged;
        if (n > last && !status.pendingSettlement && status.lastBatch?.settlementConfirmedMs) {
          cycles.push(status.lastBatch);
          last = n;
        }
      }, 5);
      try {
        for (let i = 0; i < count; i++) {
          if (paced) await delay(Math.max(0, started + i * (1000 / 120) - performance.now()));
          const observedAt = new Date(Date.parse('2026-12-04T14:03:00Z') + i).toISOString();
          observe(host, { ...quote(i), observedAt, receivedAt: observedAt });
          if (!paced && (i + 1) % 100 === 0) {
            pending += 100n;
            await waitSettled(host, pending);
            const cycle = host.observationStatus.lastBatch;
            if (last !== pending && cycle?.settlementConfirmedMs !== undefined) {
              cycles.push(cycle);
              last = pending;
            }
          }
        }
        await waitSettled(host, BigInt(count));
      } finally {
        clearInterval(sampler);
      }
      const ms = performance.now() - started;
      const status = host.observationStatus;
      const persisted = state(directory);
      console.info(
        'W03D complete-cycle sample',
        JSON.stringify({
          paced,
          count,
          ms,
          effectiveRate: count / (ms / 1000),
          eventLoopP99Ms: lag.percentile(99) / 1e6,
          queueHighWater: status.queueHighWater,
          maxResidenceMs: status.maxResidenceMs,
          hostRss: process.memoryUsage.rss(),
          pagesBefore: initialPages,
          pagesAfter: persisted.pageCount,
          retainedBytes: Buffer.byteLength(JSON.stringify(persisted.last)),
          occupancies: frames.filter((f) => f.type === 'ACK').map((f) => f.receipt?.count),
          cycles,
          samples: readFileSync(data, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as unknown),
        }),
      );
      conserve(host);
    } finally {
      lag.disable();
      if (host.awaitingExit) await stop(host);
      rmSync(directory, { recursive: true });
    }
  }
}

test('W03D selects the original latest inserted timestamp at full precision', () => {
  const prior = { ...quote(3), kind: 'quote' as const, observedAt: '2026-12-05T00:01:00Z' };
  const original = planObservations(
    [prior],
    () => null,
    undefined,
    () => randomUUID(),
  ).effects[0]?.after;
  if (!original) throw new Error('Missing prior observation fixture');

  const summarize = (timestamps: readonly string[], duplicates = false) => {
    const inserted = timestamps.map((observedAt, ordinal) => ({
      ...quote(ordinal),
      kind: 'quote' as const,
      observedAt,
    }));
    const first = inserted[0];
    const input = duplicates ? [prior, ...inserted, ...(first ? [first] : [])] : inserted;
    const planned = planObservations(
      input,
      (table, key, lookup) =>
        table === 'observations' && lookup === 'identity' && key[0] === prior.identity
          ? original
          : null,
      undefined,
      () => randomUUID(),
    );
    const hash = 'a'.repeat(64);
    const generation = randomUUID();
    const { identity } = encodeDispatch(process.pid, generation, 1, input.map(encodeObservation));
    return buildReceipt(
      {
        generation,
        sequence: 1,
        version: 3,
        protocol: 2,
        valid: 1,
        phase: 'EFFECTS',
        digest: identity.digest,
        count: identity.count,
        bytes: identity.bytes,
        batch: randomUUID(),
        binding: hash,
        seal: hash,
        evidence: hash,
        tx: randomUUID(),
        plan: '',
        lossGroups: '',
        outcomes: JSON.stringify(planned.outcomes),
      },
      1,
      input,
      planned.outcomes,
      planned.effects,
    ).counters;
  };

  const whole = '2026-12-04T14:02:00Z';
  const fraction = '2026-12-04T14:02:00.100Z';
  const equal = '2026-12-04T14:02:00.1Z';
  const nanos = '2026-12-04T14:02:00.100000002Z';
  const seconds = '2026-12-04T14:02:01Z';
  const tomorrow = '2026-12-05T00:00:00Z';
  for (const [left, right, latest] of [
    [fraction, whole, fraction],
    [whole, fraction, fraction],
    ['2026-12-04T14:02:00.09Z', equal, equal],
    [nanos, '2026-12-04T14:02:00.100000001Z', nanos],
    ['2026-12-04T14:02:00.0000000000000000001Z', whole, '2026-12-04T14:02:00.0000000000000000001Z'],
    [fraction, equal, fraction],
    [equal, fraction, equal],
    [whole, '2026-12-04T14:02:00.000Z', whole],
    ['2026-12-04T14:02:00.999999999Z', seconds, seconds],
    [tomorrow, '2026-12-04T23:59:59.999999999Z', tomorrow],
  ] as const) {
    expect(summarize([left, right]).latest, left + ' / ' + right).toBe(latest);
  }
  expect(summarize([fraction, whole], true)).toMatchObject({
    latest: fraction,
    inserted: 2,
    prior: 1,
    duplicate: 1,
  });
  expect(summarize([], true)).toMatchObject({ latest: null, inserted: 0, prior: 1, duplicate: 0 });
});

actual(
  'W03D compiled child preserves and acknowledges the chronological latest mixed precision timestamp',
  async () => {
    const directory = fixture();
    const { host, frames } = launch(directory, 'drop-authorization');
    const fractional = '2026-12-04T14:02:00.100Z';
    const whole = '2026-12-04T14:02:00Z';
    try {
      await start(host);
      observe(host, { ...quote(1), observedAt: fractional });
      observe(host, { ...quote(2), observedAt: whole });
      // A dropped first authorization makes the committed receipt inspectable
      // before the surviving host retries settlement.
      await until(
        () => host.observationStatus.pendingSettlement !== undefined || host.state === 'FAILED',
      );
      expect(host.state, host.failure).toBe('READY');
      const pending = state(directory);
      expect(pending).toMatchObject({
        watermark: 0,
        receipt: { counters: { latest: fractional, inserted: 2 } },
        observations: 2,
      });
      expect(frames.find((frame) => frame.type === 'ACK')?.receipt?.counters.latest).toBe(
        fractional,
      );
      expect(host.observationStatus).toMatchObject({
        durableAcknowledged: 2n,
        durableInserted: 2n,
        childReceived: 0,
      });
      conserve(host);
      await waitSettled(host, 2n);
      conserve(host);
      await stop(host);
      expect(host.state).toBe('STOPPED');
      expect(state(directory)).toMatchObject({
        watermark: 1,
        coveredEpoch: 1,
        last: { sequence: 1, count: 2 },
        intent: null,
        receipt: undefined,
        journal: 0,
        chunks: 0,
      });
      const db = new DatabaseSync(join(directory, leaf), { readOnly: true });
      try {
        expect(db.prepare('SELECT observed, received FROM observations ORDER BY id').all()).toEqual(
          [
            { observed: fractional, received: base.receivedAt },
            { observed: whole, received: base.receivedAt },
          ],
        );
      } finally {
        db.close();
      }
    } finally {
      if (host.awaitingExit) await stop(host);
      rmSync(directory, { recursive: true });
    }
  },
  15000,
);

async function recoveryAt(
  directory: string,
  phase: Mode,
  history = 0,
  recoveryCut?: string,
  accounting = false,
) {
  const harness = launch(
    directory,
    phase,
    true,
    history,
    recoveryCut,
    [],
    accounting ? 'surviving' : undefined,
  );
  try {
    await start(harness.host);
    expect(harness.host.startRecovery()).toBe(false);
    observe(harness.host, quote(501));
    observe(harness.host, { ...quote(502), observedAt: '2026-12-04T14:02:00.100Z' });
    await until(() => existsSync(harness.marker));
    expect(harness.host.startRecovery()).toBe(false);
    if (phase === 'BEFORE_RESERVATION') {
      const addon = process.env.TD_QUALIFICATION_OWNER_ADDON;
      if (!addon) throw new Error('Missing qualification addon');
      const contender = spawn(
        process.execPath,
        [
          fileURLToPath(
            new URL('../../dist/infrastructure/persistence/child-entry.js', import.meta.url),
          ),
          randomUUID(),
          String(process.pid),
          directory,
          addon,
          'recovery',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
      );
      const output: Buffer[] = [];
      contender.stdout.on('data', (chunk: Buffer) => output.push(chunk));
      const code = await once(contender, 'close').then((args: unknown[]) => args[0]);
      expect(code).toBe(1);
      expect(Buffer.concat(output).toString()).toContain('OWNER_REJECTED');
    }
    if (accounting) observe(harness.host, quote(709));
    const terminated = once(harness.child(), 'exit');
    expect(harness.child().kill('SIGKILL')).toBe(true);
    await terminated;
    expect(harness.host.awaitingExit).toBe(false);
    return harness;
  } catch (error) {
    if (harness.host.awaitingExit) await stop(harness.host);
    throw error;
  }
}

async function inspectReplacement(host: PersistenceChildController) {
  expect(host.startRecovery()).toBe(true);
  await until(() => host.state === 'READY' || host.state === 'FAILED');
  expect(host.state, host.failure).toBe('READY');
  expect(host.observationStatus.durablePinned).toBe(true);
  expect(host.admitObservation(quote(503))).toBe('UNAVAILABLE');
  const report = host.recoveryInspection;
  if (!report) throw new Error('Missing recovery report');
  expect(report.metrics.statements).toBeLessThanOrEqual(64);
  return report;
}

const fileDigest = (directory: string) =>
  createHash('sha256')
    .update(readFileSync(join(directory, leaf)))
    .digest('hex');

async function referenceRecovery(
  outcome: 'NOT_COMMITTED' | 'AMBIGUOUS' | 'COMMITTED',
  settle = false,
) {
  const at = '2026-12-04T14:00:00Z';
  const items = normalizeFrame(
    decodeFrame(
      '[{"T":"q","S":"SPY","z":"B","bp":10,"ap":11,"bs":1,"as":1,"bx":"V","ax":"V","c":[],"t":"2026-12-04T14:02:00Z"}]',
    ),
    new Set(['SPY']),
    'fixture',
    '2026-12-04T14:02:01Z',
  ).observations;
  expect(items).toHaveLength(1);
  const config = loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_SYMBOLS: 'SPY' });
  await withReceiptMonitorFixture(
    config,
    ({ path, reopen }) => {
      const store = reopen();
      store.sessionStarted('fixture', at);
      store.sessionReady('fixture', at);
      const ledger = store.receiptFixture;
      if (!ledger) throw new Error('Missing reference ledger');
      const run = ledger.activate();
      const intent = ledger.reserve(run, 1, items);
      if (outcome === 'AMBIGUOUS') {
        const inject = new DatabaseSync(path);
        try {
          inject.exec(
            "CREATE TRIGGER interrupted_effect BEFORE INSERT ON observations BEGIN SELECT RAISE(ABORT,'fixture'); END;",
          );
          expect(() => ledger.commit(run, 1, items)).toThrow();
        } finally {
          inject.close();
        }
      }
      if (outcome === 'COMMITTED') expect(ledger.commit(run, 1, items).accepted).toBe(1);
      const recovered = reopen().receiptFixture;
      expect(recovered?.pending()).toMatchObject({ outcome, intent });
      if (settle) {
        if (!recovered) throw new Error('Missing reference receipt ledger');
        const db = new DatabaseSync(path, { readOnly: true });
        try {
          const business = () =>
            db
              .prepare('SELECT id, observed, received, payload FROM observations ORDER BY id')
              .all();
          const original = business();
          recovered.settle(intent);
          expect(business()).toEqual(original);
          expect(recovered.pending()).toBeNull();
          expect(db.prepare('SELECT settled FROM wal_generation WHERE slot=1').get()?.settled).toBe(
            1,
          );
        } finally {
          db.close();
        }
      }
    },
    () => at,
  );
}

actual(
  'W04A recovers absent and reserved outcomes across process cuts while fencing execution',
  async () => {
    for (const [phase, outcome] of [
      ['BEFORE_RESERVATION', undefined],
      ['IN_RESERVATION', undefined],
      ['RESERVED', 'NOT_COMMITTED'],
      ['IN_FENCE', 'NOT_COMMITTED'],
    ] as const) {
      const directory = fixture();
      try {
        const { host } = await recoveryAt(directory, phase);
        try {
          const report = await inspectReplacement(host);
          expect(report.inspection.status).toBe('AVAILABLE');
          if (report.inspection.status !== 'AVAILABLE') throw new Error('Inspection unavailable');
          expect(report.inspection.watermark).toBe(0);
          expect(report.inspection.last).toBeNull();
          if (outcome) {
            expect(report.inspection.unresolved).toMatchObject({
              outcome,
              lossGroups: 1,
              batch: { sequence: 1, count: 2, phase: 'RESERVED' },
            });
            const durable = state(directory);
            if (!durable.intent) throw new Error('Missing pinned intent');
            expect(report.inspection.unresolved).toHaveProperty(
              'lossDigest',
              createHash('sha256').update(durable.intent.lossGroups).digest('hex'),
            );
            expect(JSON.parse(durable.intent.lossGroups)).toMatchObject({
              groups: [
                {
                  sessionId: 'fixture',
                  symbol: 'SPY',
                  kind: 'quote',
                  count: 2,
                  ordinals: [0, 1],
                  earliestObservedAt: '2026-12-04T14:02:00Z',
                  latestObservedAt: '2026-12-04T14:02:00.100Z',
                  earliestReceivedAt: base.receivedAt,
                  latestReceivedAt: base.receivedAt,
                },
              ],
            });
            if (phase === 'RESERVED') await referenceRecovery(outcome);
          } else {
            expect(report.inspection.unresolved).toBeNull();
            expect(report.inspection.generation).toBeNull();
          }
          const stable = fileDigest(directory);
          await stop(host);
          expect(host.start()).toBe(false);
          expect((await inspectReplacement(host)).inspection).toEqual(report.inspection);
          await stop(host);
          expect(fileDigest(directory)).toBe(stable);
          expect(state(directory)).toMatchObject({
            observations: 0,
            losses: 0,
            journal: 0,
            watermark: 0,
          });
        } finally {
          if (host.awaitingExit) await stop(host);
        }
      } finally {
        rmSync(directory, { recursive: true });
      }
    }
  },
  35_000,
);

actual(
  'W04A classifies execution-fenced outcomes conservatively and validates committed receipts after process cuts',
  async () => {
    for (const [phase, outcome, observations] of [
      ['EXECUTING', 'AMBIGUOUS', 0],
      ['IN_EFFECTS', 'AMBIGUOUS', 0],
      ['EFFECTS', 'COMMITTED', 2],
      ['RECEIPT_VALIDATED', 'COMMITTED', 2],
      ['IN_SETTLEMENT', 'COMMITTED', 2],
      ['SETTLED', undefined, 2],
    ] as const) {
      const directory = fixture();
      try {
        const { host } = await recoveryAt(directory, phase);
        try {
          const report = await inspectReplacement(host);
          expect(report.inspection.status).toBe('AVAILABLE');
          const durable = state(directory);
          expect(durable.observations).toBe(observations);
          expect(durable.losses).toBe(0);
          if (report.inspection.status !== 'AVAILABLE') throw new Error('Inspection unavailable');
          if (outcome) {
            expect(report.inspection.unresolved).toMatchObject({ outcome, batch: { sequence: 1 } });
            expect(recoverySequence(report.inspection, String(durable.generation), 1)).toBe(
              'UNRESOLVED',
            );
            expect(report.inspection.watermark).toBe(0);
            if (phase === 'EXECUTING' || phase === 'EFFECTS') await referenceRecovery(outcome);
            if (outcome === 'COMMITTED' && durable.receipt)
              expect(report.inspection.unresolved).toHaveProperty(
                'receipt',
                receiptIdentity(durable.receipt).receipt,
              );
          } else {
            expect(report.inspection.unresolved).toBeNull();
            expect(report.inspection.watermark).toBe(1);
            expect(report.inspection.last).toBe(JSON.stringify(durable.last));
            expect(recoverySequence(report.inspection, String(durable.generation), 1)).toBe(
              'LAST_SETTLED',
            );
            expect(recoverySequence(report.inspection, String(durable.generation), 2)).toBe(
              'FUTURE',
            );
            expect(recoverySequence(report.inspection, randomUUID(), 1)).toBe('CONTRADICTORY');
          }
          const stable = fileDigest(directory);
          await stop(host);
          expect((await inspectReplacement(host)).inspection).toEqual(report.inspection);
          await stop(host);
          expect(fileDigest(directory)).toBe(stable);
        } finally {
          if (host.awaitingExit) await stop(host);
        }
      } finally {
        rmSync(directory, { recursive: true });
      }
    }
  },
  45_000,
);

actual(
  'W04A preserves invalid durable evidence without replay or settlement',
  async () => {
    const directory = fixture();
    try {
      const { host, child } = await recoveryAt(directory, 'EFFECTS');
      const db = new DatabaseSync(join(directory, leaf));
      try {
        const row = db
          .prepare("SELECT sql FROM sqlite_schema WHERE name='durable_receipt_fixed'")
          .get();
        if (typeof row?.sql !== 'string') throw new Error('Missing receipt guard');
        db.exec('BEGIN IMMEDIATE; DROP TRIGGER durable_receipt_fixed;');
        db.prepare('UPDATE durable_receipt SET body=?').run('{}');
        db.exec(row.sql);
        db.exec('COMMIT');
      } finally {
        db.close();
      }
      const stable = fileDigest(directory);
      try {
        expect((await inspectReplacement(host)).inspection).toMatchObject({
          status: 'AVAILABLE',
          unresolved: { outcome: 'AMBIGUOUS', batch: { phase: 'EFFECTS' } },
        });
        const launch = host.recoveryInspection?.launch;
        if (!launch) throw new Error('Missing inspection launch');
        child().stdin.write(
          encodeDispatch(process.pid, launch, 1, [encodeObservation(quote(503))]).frame,
        );
        await until(() => !host.awaitingExit);
        expect(host.failure).toBe('PROTOCOL_REJECTED');
        expect(fileDigest(directory)).toBe(stable);

        const incompatible = new DatabaseSync(join(directory, leaf));
        incompatible.exec('PRAGMA user_version=99');
        incompatible.close();
        const incompatibleDigest = fileDigest(directory);
        expect(host.startRecovery()).toBe(true);
        await until(() => host.state === 'FAILED' && !host.awaitingExit);
        expect(host.failure).toBe('DATABASE_REJECTED');
        expect(host.recoveryInspection).toBeUndefined();
        expect(fileDigest(directory)).toBe(incompatibleDigest);
      } finally {
        if (host.awaitingExit) await stop(host);
      }
    } finally {
      rmSync(directory, { recursive: true });
    }
  },
  20_000,
);

actual(
  'W04A measures indexed replacement inspection with bounded prior histories',
  async () => {
    for (const history of [1000, 10000]) {
      const directory = fixture();
      try {
        const { host } = await recoveryAt(directory, 'EFFECTS', history);
        try {
          const started = performance.now();
          const report = await inspectReplacement(host);
          expect(report.inspection).toMatchObject({
            status: 'AVAILABLE',
            unresolved: { outcome: 'COMMITTED' },
          });
          const hostMs = performance.now() - started;
          expect(state(directory).observations).toBe(history + 2);
          const db = new DatabaseSync(join(directory, leaf), { readOnly: true });
          try {
            for (const [sql, ...args] of [
              ['SELECT id FROM observations WHERE identity=?', 'identity-501'],
              [
                'SELECT digest FROM guard_catalog WHERE table_name=? AND row_key=?',
                'observations',
                '["row-501"]',
              ],
            ] as const) {
              const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args);
              expect(plan[0]?.detail).toMatch(/SEARCH/);
            }
          } finally {
            db.close();
          }
          console.log(
            'W04A replacement sample',
            JSON.stringify({
              history,
              hostMs,
              ...report.metrics,
            }),
          );
        } finally {
          if (host.awaitingExit) await stop(host);
        }
      } finally {
        rmSync(directory, { recursive: true });
      }
    }
  },
  45_000,
);

actual(
  'W04A-R1 publishes an immutable recovery report for each durable outcome',
  async () => {
    for (const [phase, outcome, hasLast] of [
      ['RESERVED', 'NOT_COMMITTED', false],
      ['EFFECTS', 'COMMITTED', false],
      ['EXECUTING', 'AMBIGUOUS', false],
      ['BEFORE_RESERVATION', undefined, false],
      ['SETTLED', undefined, true],
    ] as const) {
      const directory = fixture();
      try {
        const { host } = await recoveryAt(directory, phase);
        try {
          const published = await inspectReplacement(host);
          const validated = structuredClone(published);
          if (validated.inspection.status !== 'AVAILABLE')
            throw new Error('Missing available recovery evidence');
          expect(validated.inspection.unresolved?.outcome).toBe(outcome);
          expect(validated.inspection.last !== null).toBe(hasLast);
          const stable = fileDigest(directory);
          const accounting = host.observationStatus;

          expect(Reflect.set(published, 'v', 9)).toBe(false);
          expect(Reflect.set(published.metrics, 'inspectUs', 0)).toBe(false);
          expect(Reflect.set(published.inspection, 'watermark', 999)).toBe(false);
          expect(Reflect.set(published.inspection, 'last', '{}')).toBe(false);
          if (published.inspection.status === 'AVAILABLE') {
            const unresolved = published.inspection.unresolved;
            if (unresolved) {
              expect(Reflect.set(unresolved, 'outcome', 'FABRICATED')).toBe(false);
              expect(Reflect.set(unresolved.batch, 'digest', 'f'.repeat(64))).toBe(false);
              expect(Reflect.set(unresolved.batch, 'phase', 'EXECUTING')).toBe(false);
              if (unresolved.outcome === 'NOT_COMMITTED')
                expect(Reflect.set(unresolved, 'lossGroups', [])).toBe(false);
              const detail = unresolved.outcome === 'NOT_COMMITTED' ? 'lossDigest' : 'receipt';
              expect(Reflect.defineProperty(unresolved, detail, { value: 'f'.repeat(64) })).toBe(
                false,
              );
            } else expect(Reflect.set(published.inspection, 'unresolved', {})).toBe(false);
          }

          expect(host.recoveryInspection).toEqual(validated);
          expect(host.observationStatus).toEqual(accounting);
          expect(host.observationStatus.durablePinned).toBe(true);
          expect(host.admitObservation(quote(504))).toBe('UNAVAILABLE');
          await stop(host);
          expect(fileDigest(directory)).toBe(stable);
        } finally {
          if (host.awaitingExit) await stop(host);
        }
      } finally {
        rmSync(directory, { recursive: true });
      }
    }
  },
  35_000,
);

function committedAction(directory: string): Extract<RecoveryAction, { kind: 'SETTLE_COMMITTED' }> {
  const { intent, receipt, watermark } = state(directory);
  if (!intent || !receipt) throw new Error('Missing committed fixture evidence');
  return {
    kind: 'SETTLE_COMMITTED',
    ...receiptIdentity(receipt),
    binding: intent.binding,
    batch: intent.batch,
    authorization: randomUUID(),
    watermark,
  };
}

async function recoveryReply(host: PersistenceChildController, action: RecoveryAction) {
  expect(host.requestRecovery(action)).toBe(true);
  await until(() => !!host.recoveryConfirmation || host.state === 'FAILED');
  const reply = host.recoveryConfirmation;
  if (!reply) throw new Error('Recovery request failed: ' + (host.failure ?? 'unknown'));
  expect(Object.isFrozen(reply)).toBe(true);
  expect(Reflect.set(reply, 'result', 'REFUSED')).toBe(false);
  return reply;
}

actual(
  'W04B-R3 settles validated committed recovery and reconciles the exact retained identity',
  async () => {
    const dir = fixture();
    const { host } = await recoveryAt(dir, 'EFFECTS');
    try {
      const action = committedAction(dir);
      const original = state(dir);
      await inspectReplacement(host);
      await referenceRecovery('COMMITTED', true);
      const digest = fileDigest(dir);
      const denied = await recoveryReply(host, { ...action, receipt: '0'.repeat(64) });
      expect(denied.result).toBe('REFUSED');
      expect(fileDigest(dir)).toBe(digest);
      const accounting = host.observationStatus;
      const accepted = await recoveryReply(host, action);
      expect(accepted.result).toBe('COMMITTED_RECOVERY');
      const terminal = readRetainedSettlement(accepted.terminal, true);
      expect(terminal).toMatchObject({
        v: 2,
        outcome: 'COMMITTED_RECOVERY',
        authorization: action.authorization,
        count: 2,
        counters: { inserted: 2, prior: 0, duplicate: 0, latest: '2026-12-04T14:02:00.100Z' },
      });
      expect(host.observationStatus).toEqual(accounting);
      const after = fileDigest(dir);
      expect((await recoveryReply(host, action)).result).toBe('PREVIOUSLY_SETTLED');
      expect((await recoveryReply(host, { ...action, authorization: randomUUID() })).result).toBe(
        'REFUSED',
      );
      const request = {
        kind: 'RECONCILE' as const,
        authorization: randomUUID(),
        seal: terminal.seal,
        generation: action.generation,
        sequence: action.sequence,
        count: action.count,
        bytes: action.bytes,
        digest: action.digest,
        receipt: action.receipt,
        binding: action.binding,
      };
      expect((await recoveryReply(host, request)).terminal).toBe(accepted.terminal);
      expect(host.admitObservation(quote(504))).toBe('UNAVAILABLE');
      await stop(host);
      expect((await inspectReplacement(host)).inspection).toMatchObject({
        status: 'AVAILABLE',
        unresolved: null,
        watermark: 1,
        last: accepted.terminal,
      });
      expect((await recoveryReply(host, request)).result).toBe('PREVIOUSLY_SETTLED');
      await stop(host);
      expect(fileDigest(dir)).toBe(after);
      const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
      try {
        expect(
          db
            .prepare(
              `SELECT (SELECT count(*) FROM observations) AS observations,
        (SELECT count(*) FROM guard_catalog) AS catalog,
        (SELECT count(*) FROM durable_intent) AS intents,
        (SELECT count(*) FROM durable_receipt) AS receipts,
        (SELECT count(*) FROM durable_input) AS chunks,
        (SELECT count(*) FROM guard_journal) AS journal,
        (SELECT count(*) FROM observation_losses) AS losses`,
            )
            .get(),
        ).toMatchObject({
          observations: original.observations,
          catalog: original.catalog,
          intents: 0,
          receipts: 0,
          chunks: 0,
          journal: 0,
          losses: 0,
        });
        expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
      } finally {
        db.close();
      }
    } finally {
      if (host.awaitingExit) await stop(host);
      rmSync(dir, { recursive: true });
    }
  },
  25_000,
);

actual(
  'W04B-R3 preserves atomic committed recovery across a transaction cut and lost confirmation',
  async () => {
    for (const cut of ['IN_COMMITTED_RECOVERY', 'COMMITTED_RECOVERY']) {
      const dir = fixture();
      const { host, child, marker } = await recoveryAt(dir, 'EFFECTS', 0, cut);
      try {
        const action = committedAction(dir);
        rmSync(marker, { force: true });
        await inspectReplacement(host);
        const original = fileDigest(dir);
        expect(host.requestRecovery(action)).toBe(true);
        await until(() => existsSync(marker) || host.state === 'FAILED');
        expect(host.state, host.failure).toBe('READY');
        expect(host.recoveryConfirmation).toBeUndefined();
        const exit = once(child(), 'exit');
        expect(child().kill('SIGKILL')).toBe(true);
        await exit;
        const inspection = (await inspectReplacement(host)).inspection;
        if (cut === 'IN_COMMITTED_RECOVERY') {
          expect(inspection).toMatchObject({
            status: 'AVAILABLE',
            watermark: 0,
            unresolved: { outcome: 'COMMITTED' },
          });
          await stop(host);
          expect(fileDigest(dir)).toBe(original);
        } else {
          expect(inspection).toMatchObject({ status: 'AVAILABLE', watermark: 1, unresolved: null });
          expect((await recoveryReply(host, action)).result).toBe('PREVIOUSLY_SETTLED');
          expect(host.admitObservation(quote(504))).toBe('UNAVAILABLE');
        }
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
  },
  30_000,
);

actual(
  'W04B-R3 reconciles normal settlement and refuses a non-committed recovery target',
  async () => {
    for (const phase of ['SETTLED', 'EXECUTING', 'BEFORE_RESERVATION'] as const) {
      const dir = fixture();
      const { host } = await recoveryAt(dir, phase);
      try {
        const previous = state(dir);
        await inspectReplacement(host);
        const original = fileDigest(dir);
        if (previous.last) {
          const result = await recoveryReply(host, {
            kind: 'RECONCILE',
            generation: previous.last.generation,
            sequence: previous.last.sequence,
            digest: previous.last.digest,
            count: previous.last.count,
            bytes: previous.last.bytes,
            receipt: previous.last.receipt,
            binding: previous.last.binding,
            seal: previous.last.seal,
            authorization: randomUUID(),
          });
          expect(result.result).toBe('PREVIOUSLY_SETTLED');
          expect(result.terminal).toBe(JSON.stringify(previous.last));
        } else {
          const i = previous.intent;
          const result = await recoveryReply(host, {
            kind: 'SETTLE_COMMITTED',
            generation: i?.generation ?? randomUUID(),
            sequence: 1,
            digest: i?.digest ?? '0'.repeat(64),
            count: i?.count ?? 2,
            bytes: i?.bytes ?? 1024,
            receipt: '0'.repeat(64),
            binding: i?.binding ?? '0'.repeat(64),
            batch: i?.batch ?? randomUUID(),
            watermark: 0,
            authorization: randomUUID(),
          });
          expect(result.result).toBe('REFUSED');
        }
        expect(fileDigest(dir)).toBe(original);
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
  },
  25_000,
);

test('W04B-R3 bounds and validates the committed recovery terminal codec', () => {
  const id = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
  const hash = 'f'.repeat(64);
  const latest = '2026-12-04T14:02:00.' + '9'.repeat(19) + 'Z';
  const receipt: DurableReceipt = {
    v: 1,
    schema: 5,
    evidenceVersion: 3,
    generation: id,
    sequence: Number.MAX_SAFE_INTEGER,
    digest: hash,
    count: 100,
    bytes: 524288,
    batch: id,
    binding: hash,
    seal: hash,
    fence: hash,
    tx: id,
    effect: hash,
    epoch: Number.MAX_SAFE_INTEGER,
    counters: {
      inserted: 100,
      prior: 0,
      duplicate: 0,
      quote: 0,
      trade: 100,
      eligible: 100,
      history: 0,
      late: 0,
      advanced: 100,
      gaps: 100,
      conditions: 100,
      loss: 0,
      latest,
    },
  };
  const encoded = committedTerminal(receipt, id);
  const widthOnly = {
    ...(JSON.parse(encoded) as Record<string, unknown>),
    counters: {
      ...Object.fromEntries(Object.keys(receipt.counters).map((key) => [key, 100])),
      loss: 0,
      latest,
    },
  };
  expect(Buffer.byteLength(JSON.stringify(widthOnly))).toBeLessThanOrEqual(1024);
  expect(readRetainedSettlement(encoded, true)).toMatchObject({
    v: 2,
    count: 100,
    counters: { latest },
    authorization: id,
  });
  expect(() => readRetainedSettlement(encoded, false)).toThrow();
  expect(() => readRetainedSettlement(Buffer.from(encoded), true)).toThrow();
  expect(() => readRetainedSettlement(encoded.padEnd(1025, ' '), true)).toThrow();
  expect(() => readRetainedSettlement(encoded.replace('"v":2', '"v":3'), true)).toThrow();
  expect(() =>
    readRetainedSettlement(encoded.replace('"count":100', '"count":99'), true),
  ).toThrow();
  console.info(
    'W04B-R3 committed terminal width',
    JSON.stringify({
      valid: Buffer.byteLength(encoded),
      upperBound: Buffer.byteLength(JSON.stringify(widthOnly)),
    }),
  );
});

actual(
  'W04B-R3 measures integrated committed recovery across bounded prior histories',
  async () => {
    for (const history of [1000, 10000]) {
      const dir = fixture();
      const { host, data } = await recoveryAt(dir, 'EFFECTS', history);
      try {
        const action = committedAction(dir);
        const original = state(dir);
        const startup = performance.now();
        const report = await inspectReplacement(host);
        const startupMs = performance.now() - startup;
        const start = performance.now();
        const result = await recoveryReply(host, action);
        const actionMs = performance.now() - start;
        expect(result.result).toBe('COMMITTED_RECOVERY');
        const repeat = performance.now();
        expect((await recoveryReply(host, action)).result).toBe('PREVIOUSLY_SETTLED');
        console.log(
          'W04B-R3 committed sample',
          JSON.stringify({
            history,
            startupMs,
            actionMs,
            reconcileMs: performance.now() - repeat,
            terminalBytes: Buffer.byteLength(result.terminal ?? ''),
            priorPages: original.pageCount,
            originalJournalRows: original.journal,
            stages: JSON.parse(readFileSync(data, 'utf8').trim()) as Record<string, number>,
            inspection: report.metrics,
          }),
        );
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
  },
  40_000,
);
async function reserveKnownLoss(
  directory: string,
  items: readonly unknown[],
  seed: readonly Effect[],
  history = 0,
  cut?: string,
  accounting = false,
) {
  const launched = launch(
    directory,
    'RESERVED',
    true,
    history,
    cut,
    seed,
    accounting ? 'surviving' : undefined,
  );
  const { host, child, marker } = launched;
  try {
    await start(host);
    for (const item of items) observe(host, item);
    await until(() => existsSync(marker) || host.state === 'FAILED');
    expect(host.state, host.failure).toBe('READY');
    if (accounting) observe(host, quote(719));
    const exited = once(child(), 'exit');
    expect(child().kill('SIGKILL')).toBe(true);
    await exited;
    rmSync(marker);
    const { intent } = state(directory);
    if (!intent) throw new Error('Missing reserved intent');
    expect(intent.phase).toBe('RESERVED');
    const action = {
      kind: 'SETTLE_KNOWN_LOSS',
      generation: intent.generation,
      sequence: intent.sequence,
      batch: intent.batch,
      digest: intent.digest,
      binding: intent.binding,
      count: intent.count,
      bytes: intent.bytes,
      authorization: randomUUID(),
      watermark: 0,
      groupSeal: createHash('sha256').update(intent.lossGroups).digest('hex'),
      at: '2026-12-04T14:10:00Z',
    } as const;
    return { ...launched, action };
  } catch (error) {
    if (host.awaitingExit) await stop(host);
    throw error;
  }
}

actual(
  'W04B-R4 settles the original full-image permit overflow and retains exact loss evidence',
  async () => {
    const dir = fixture();
    const at = '2026-12-04T14:00:00Z';
    const image = [2, 'SPY', 'quote', at, null, '', 'disconnected', at, null, null, 1];
    const remaining = 16384 - Buffer.byteLength(JSON.stringify(image));
    image[5] = '"'.repeat(Math.floor(remaining / 2)) + 'a'.repeat(remaining % 2);
    const { host, action } = await reserveKnownLoss(
      dir,
      [{ ...quote(601), observedAt: at }],
      [{ table: 'gaps', before: null, after: image, operation: 'INSERT', input: null }],
    );
    try {
      const resultImage = image.slice();
      resultImage[6] = 'storage_failure';
      resultImage[7] = action.at;
      expect(Buffer.byteLength(JSON.stringify(image))).toBe(16384);
      expect(Buffer.byteLength(JSON.stringify(resultImage))).toBe(16387);
      await inspectReplacement(host);
      const accepted = await recoveryReply(host, action);
      expect(accepted.result, host.failure).toBe('KNOWN_LOSS_RECOVERY');
      const retained = readRetainedSettlement(accepted.terminal, true);
      expect(retained).toMatchObject({
        v: 3,
        groups: 1,
        effects: 2,
        firstLoss: 1,
        epoch: 1,
        externalLossUnknown: true,
      });
      expect((await recoveryReply(host, action)).result).toBe('PREVIOUSLY_SETTLED');
      expect((await recoveryReply(host, { ...action, authorization: randomUUID() })).result).toBe(
        'REFUSED',
      );
      await stop(host);
      const report = await inspectReplacement(host);
      expect(report.inspection).toMatchObject({
        status: 'AVAILABLE',
        watermark: 1,
        unresolved: null,
      });
      expect((await recoveryReply(host, action)).terminal).toBe(accepted.terminal);
      if (retained.v !== 3) throw new Error('Missing known-loss terminal');
      expect(
        (
          await recoveryReply(host, {
            generation: action.generation,
            sequence: action.sequence,
            batch: action.batch,
            digest: action.digest,
            binding: action.binding,
            count: action.count,
            bytes: action.bytes,
            kind: 'RECONCILE_LOSS',
            authorization: randomUUID(),
            seal: retained.seal,
          })
        ).terminal,
      ).toBe(accepted.terminal);

      const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
      try {
        const row = db.prepare('SELECT * FROM gaps WHERE id=2').get();
        expect(Object.values(row ?? {})).toEqual(resultImage);
        expect(db.prepare('SELECT count(*) AS count FROM observations').get()?.count).toBe(0);
        expect(db.prepare('SELECT count(*) AS count FROM observation_losses').get()?.count).toBe(1);
        const expected = (connection: DatabaseSync) =>
          connection
            .prepare(
              `SELECT session_id,symbol,kind,count,first_observed,last_observed,
          first_received,last_received,reason,detected FROM observation_losses ORDER BY id`,
            )
            .all();
        const config = loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_SYMBOLS: 'SPY' });
        const normalized = normalizeFrame(
          decodeFrame(
            '[{"T":"q","S":"SPY","z":"A","bp":10,"ap":11,"bs":1,"as":1,"bx":"V","ax":"V","c":[],"t":"2026-12-04T14:00:00Z"}]',
          ),
          new Set(['SPY']),
          'fixture',
          base.receivedAt,
        ).observations;
        await withReceiptMonitorFixture(
          config,
          ({ path, reopen }) => {
            const reference = reopen();
            reference.sessionStarted('fixture', at);
            reference.sessionReady('fixture', at);
            const ledger = reference.receiptFixture;
            if (!ledger) throw new Error('Missing reference ledger');
            const intent = ledger.reserve(ledger.activate(), 1, normalized);
            const replacement = reopen().receiptFixture;
            if (!replacement) throw new Error('Missing reference replacement');
            expect(replacement.pending()).toMatchObject({ outcome: 'NOT_COMMITTED' });
            replacement.settle(intent);
            const referenceDb = new DatabaseSync(path, { readOnly: true });
            try {
              const times = [
                'first_observed',
                'last_observed',
                'first_received',
                'last_received',
                'detected',
              ];
              const candidateRows = expected(db);
              const referenceRows = expected(referenceDb);
              expect(candidateRows).toHaveLength(1);
              expect(referenceRows).toHaveLength(1);
              expect(candidateRows[0]).toMatchObject({
                first_observed: at,
                last_observed: at,
                detected: action.at,
              });
              expect(
                candidateRows.map((row) =>
                  Object.entries(row).filter(([key]) => !times.includes(key)),
                ),
              ).toEqual(
                referenceRows.map((row) =>
                  Object.entries(row).filter(([key]) => !times.includes(key)),
                ),
              );
              for (const key of times) {
                expect(
                  compareUtcTimestamps(
                    String(candidateRows[0]?.[key]),
                    String(referenceRows[0]?.[key]),
                  ),
                ).toBe(0);
              }
              expect(replacement.pending()).toBeNull();
            } finally {
              referenceDb.close();
            }
          },
          () => action.at,
        );

        expect(db.prepare('SELECT count(*) AS count FROM guard_permit').get()?.count).toBe(0);
        expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
      } finally {
        db.close();
      }
    } finally {
      if (host.awaitingExit) await stop(host);
      rmSync(dir, { recursive: true });
    }
  },
  35_000,
);

function maximumLossFixture(shared: boolean) {
  const channels = shared ? 30 : 60;
  const items = Array.from({ length: 60 }, (_, n) => ({
    id: 'row-' + String(n),
    identity: 'identity-' + String(n),
    correlationId: 'fixture',
    sessionId: shared && n % 2 ? 'prior-session' : 'fixture',
    provider: 'synthetic',
    feed: 'fixture',
    symbol: 'S' + String(shared ? Math.floor(n / 2) : n),
    kind: 'trade',
    tape: 'A',
    observedAt: base.observedAt,
    receivedAt: base.receivedAt,
    tradeId: 'trade-' + String(n),
    price: '12',
    size: '1',
    exchange: 'V',
    conditions: [],
  }));
  const session = [
    'fixture',
    '2026-12-04T14:00:00.000000000Z',
    '2026-12-04T14:00:00.000000000Z',
    null,
    null,
  ];
  const policy = { symbol: 'SPY', threshold: '11' };
  const originalGroups = durableLossGroups(items as Parameters<typeof durableLossGroups>[0]);
  const images = (padding: number[]) =>
    items.map((e, i): Image => [
      e.id,
      e.identity,
      e.symbol,
      e.kind,
      e.observedAt,
      e.receivedAt,
      encodeObservation(e) + ' '.repeat(padding[i] ?? 0),
      'STATE_ELIGIBLE',
      'CURRENT_SESSION_ELIGIBLE',
      1,
    ]);
  function originalPlan(rows: Image[]) {
    const witnesses: unknown[] = [];
    const read: ReadGuarded = (table, key, lookup = 'key') => {
      const found =
        table === 'sessions'
          ? session
          : table === 'observations'
            ? (rows.find((row) => row[1] === key[0]) ?? null)
            : null;
      witnesses.push([
        table,
        lookup,
        key,
        found === null ? null : hashDurableImage(table, found),
        discloseWitness(table, found),
      ]);
      return found;
    };
    const { effects, outcomes } = planObservations(items, read, policy, () => {
      throw new Error('Unexpected event');
    });
    expect(effects).toHaveLength(0);
    const sealed = sealPlan(randomUUID(), effects, outcomes, hashDurableImage);
    return compactDurablePlan(sealed, [], witnesses, policy);
  }
  const padding = items.map(() => 1);
  const target = 256 * 1024;
  const residue =
    target - Buffer.byteLength(originalGroups) - Buffer.byteLength(originalPlan(images(padding)));
  expect(residue).toBeGreaterThan(0);
  for (let i = 0; i < padding.length; i++)
    padding[i] = 1 + Math.floor(residue / padding.length) + (i < residue % padding.length ? 1 : 0);
  const rows = images(padding);
  expect(rows.every((r) => Buffer.byteLength(String(r[6])) <= 8192)).toBe(true);
  expect(Buffer.byteLength(originalGroups) + Buffer.byteLength(originalPlan(rows))).toBe(target);
  const seed: Effect[] = [];
  for (const [i, e] of items.entries()) {
    seed.push({
      table: 'observations',
      before: null,
      after: rows[i] ?? [],
      operation: 'INSERT',
      input: null,
    });
    if (!shared || i % 2 === 0)
      seed.push(
        {
          table: 'latest',
          before: null,
          after: [e.symbol, 'trade', e.observedAt, encodeObservation(e), 0],
          operation: 'INSERT',
          input: null,
        },
        {
          table: 'condition_state',
          before: null,
          after: [e.symbol, '11', 1, 1],
          operation: 'INSERT',
          input: null,
        },
      );
  }
  return { items, seed, channels, target };
}
actual(
  'W04B-R4 streams maximum reservations across process cuts and shared dependencies',
  async () => {
    for (const { shared, history, cut } of [
      { shared: false, history: 1000, cut: undefined },
      { shared: true, history: 10000, cut: undefined },
      { shared: false, history: 10000, cut: undefined },
      ...[
        'BEFORE_RECOVERY',
        'IN_KNOWN_LOSS_EFFECT',
        'MID_KNOWN_LOSS',
        'IN_KNOWN_LOSS_SETTLEMENT',
        'KNOWN_LOSS_COMMITTED',
      ].map((cut) => ({ shared: false, history: 0, cut })),
    ]) {
      const dir = fixture();
      const { items, seed, channels, target } = maximumLossFixture(shared);
      const { host, action, child, marker, data } = await reserveKnownLoss(
        dir,
        items,
        seed,
        history,
        cut,
      );
      try {
        const before = state(dir);
        const original = fileDigest(dir);
        if (!before.intent) throw new Error('Missing maximum reservation');
        expect(
          Buffer.byteLength(before.intent.plan) + Buffer.byteLength(before.intent.lossGroups),
        ).toBe(target);
        expect(before).toMatchObject({ observations: history + 60, losses: 0, watermark: 0 });
        const inspection = await inspectReplacement(host);
        let terminal: string | null;
        if (cut) {
          expect(host.requestRecovery(action)).toBe(true);
          await until(() => existsSync(marker) || host.state === 'FAILED');
          expect(host.state, host.failure).not.toBe('FAILED');
          const exited = once(child(), 'exit');
          expect(child().kill('SIGKILL')).toBe(true);
          await exited;
          rmSync(marker);
          const report = await inspectReplacement(host);
          if (cut === 'KNOWN_LOSS_COMMITTED') {
            expect(report.inspection).toMatchObject({
              status: 'AVAILABLE',
              watermark: 1,
              unresolved: null,
            });
            const reply = await recoveryReply(host, action);
            expect(reply.result).toBe('PREVIOUSLY_SETTLED');
            terminal = reply.terminal;
          } else {
            expect(report.inspection).toMatchObject({
              status: 'AVAILABLE',
              watermark: 0,
              unresolved: { outcome: 'NOT_COMMITTED' },
            });
            expect(fileDigest(dir)).toBe(original);
            expect(state(dir)).toMatchObject({
              observations: history + 60,
              losses: 0,
              watermark: 0,
              journal: 0,
            });
            const reply = await recoveryReply(host, action);
            expect(reply.result).toBe('KNOWN_LOSS_RECOVERY');
            terminal = reply.terminal;
          }
        } else {
          const start = performance.now();
          const reply = await recoveryReply(host, action);
          const publicationMs = performance.now() - start;
          expect(reply.result, host.failure).toBe('KNOWN_LOSS_RECOVERY');
          const repetition = performance.now();
          expect((await recoveryReply(host, action)).terminal).toBe(reply.terminal);
          console.log('W04B-R4 host sample', {
            history,
            ...inspection.metrics,
            publicationMs,
            repeatMs: performance.now() - repetition,
            terminalBytes: Buffer.byteLength(reply.terminal ?? ''),
          });
          terminal = reply.terminal;
          console.log('W04B-R4 known-loss sample', history, readFileSync(data, 'utf8').trim());
        }
        expect(readRetainedSettlement(terminal, true)).toMatchObject({
          v: 3,
          count: 60,
          groups: 60,
          effects: 60 + 3 * channels,
          epoch: 1,
        });
        const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
        try {
          const counts = db
            .prepare(
              `SELECT (SELECT count(*) FROM observations) observations,
          (SELECT count(*) FROM observation_losses) losses,(SELECT count(*) FROM gaps WHERE symbol<>'SPY') gaps,
          (SELECT count(*) FROM latest WHERE uncertain=1) uncertain,(SELECT count(*) FROM condition_state WHERE armed=0) disarmed,
          (SELECT count(*) FROM conditions) conditions,(SELECT watermark FROM durable_generation) watermark,
          (SELECT count(*) FROM durable_intent) intents,(SELECT count(*) FROM durable_input) chunks,
          (SELECT count(*) FROM guard_journal) journal,(SELECT count(*) FROM guard_catalog) catalog`,
            )
            .get();
          expect(counts).toMatchObject({
            observations: history + 60,
            losses: 60,
            gaps: channels,
            uncertain: channels,
            disarmed: channels,
            conditions: 0,
            watermark: 1,
            intents: 0,
            chunks: 0,
            journal: 0,
            catalog: history + 122 + 3 * channels,
          });
          expect(
            db
              .prepare(
                'SELECT session_id,symbol,kind,count,first_observed,last_observed,first_received,last_received FROM observation_losses ORDER BY id',
              )
              .all(),
          ).toEqual(
            items.map((item) => ({
              session_id: item.sessionId,
              symbol: item.symbol,
              kind: item.kind,
              count: 1,
              first_observed: item.observedAt,
              last_observed: item.observedAt,
              first_received: item.receivedAt,
              last_received: item.receivedAt,
            })),
          );
          const leaders = items
            .filter((_, index) => !shared || index % 2 === 0)
            .sort((left, right) =>
              left.symbol < right.symbol ? -1 : Number(left.symbol !== right.symbol),
            );
          expect(
            db
              .prepare('SELECT symbol,kind,observed,payload,uncertain FROM latest ORDER BY symbol')
              .all(),
          ).toEqual(
            leaders.map((item) => ({
              symbol: item.symbol,
              kind: item.kind,
              observed: item.observedAt,
              payload: encodeObservation(item),
              uncertain: 1,
            })),
          );
          expect(
            db
              .prepare('SELECT symbol,threshold,side,armed FROM condition_state ORDER BY symbol')
              .all(),
          ).toEqual(
            leaders.map((item) => ({ symbol: item.symbol, threshold: '11', side: 1, armed: 0 })),
          );
          expect(
            db
              .prepare(
                "SELECT symbol,kind,started,resumed,reason,latest_reason,detected,recovered_session,recovery_boundary,external_loss_unknown FROM gaps WHERE symbol<>'SPY' ORDER BY symbol",
              )
              .all(),
          ).toEqual(
            leaders.map((item) => ({
              symbol: item.symbol,
              kind: item.kind,
              started: item.receivedAt,
              resumed: null,
              reason: 'storage_failure',
              latest_reason: 'storage_failure',
              detected: action.at,
              recovered_session: null,
              recovery_boundary: null,
              external_loss_unknown: 1,
            })),
          );
          expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
          expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        } finally {
          db.close();
        }
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
  },
  120_000,
);

test('W04B-R4 bounds each recovery delta and the maximum-width retained terminal', () => {
  const time = '2026-12-04T14:00:00.1234567890123456789Z';
  expect(time).toHaveLength(40);
  const image = [1, 'SPY', 'quote', time, null, 'prior', 'storage_failure', time, null, null, 1];
  expect(Buffer.byteLength(encodeRecoveryDelta('gaps', image))).toBe(114);
  expect(encodeRecoveryDelta('latest', [])).toBe('{"v":1}');
  expect(encodeRecoveryDelta('condition_state', [])).toBe('{"v":1}');
  expect(() => encodeRecoveryDelta('observations', image)).toThrow();
  expect(() =>
    encodeRecoveryDelta('gaps', [...image.slice(0, 3), time.replace('Z', '1Z'), ...image.slice(4)]),
  ).toThrow();
  const hash = 'f'.repeat(64);
  const max = Number.MAX_SAFE_INTEGER;
  const body = {
    v: 3,
    outcome: 'KNOWN_LOSS_RECOVERY',
    generation: randomUUID(),
    sequence: max,
    digest: hash,
    count: 100,
    bytes: 512 * 1024,
    binding: hash,
    batch: randomUUID(),
    authorization: randomUUID(),
    at: time,
    groups: 60,
    groupSeal: hash,
    effects: 240,
    effect: hash,
    firstLoss: max - 59,
    lossSeal: hash,
    epoch: max,
    externalLossUnknown: true,
  } as const;
  const terminal = knownLossTerminal(body);
  expect(Buffer.byteLength(terminal)).toBeLessThanOrEqual(1024);
  expect(readRetainedSettlement(terminal, true)).toMatchObject(body);
  expect(() =>
    readRetainedSettlement(terminal.replace('"epoch":' + String(max), '"epoch":1'), true),
  ).toThrow();
  expect(() => readRetainedSettlement(terminal, false)).toThrow();
  console.log('W04B-R4 maximum-width terminal bytes', Buffer.byteLength(terminal));
});

actual(
  'W04B-R4 rejects incorrect OLD and unauthorized NEW images and rolls back',
  async () => {
    for (const cut of ['CORRUPT_OLD', 'CORRUPT_NEW']) {
      const dir = fixture();
      const at = '2026-12-04T14:20:00Z';
      const { host, action } = await reserveKnownLoss(
        dir,
        [{ ...quote(601), observedAt: at, receivedAt: '2026-12-04T14:20:01Z' }],
        [
          {
            table: 'gaps',
            operation: 'INSERT',
            input: null,
            before: null,
            after: [2, 'SPY', 'quote', at, null, 'preserved', 'disconnected', at, null, null, 1],
          },
        ],
        0,
        cut,
      );
      try {
        const before = fileDigest(dir);
        await inspectReplacement(host);
        expect(host.requestRecovery(action)).toBe(true);
        await until(() => host.state === 'FAILED');
        expect(host.failure).toBe('DATABASE_REJECTED');
        await until(() => !host.awaitingExit);
        expect(fileDigest(dir)).toBe(before);
        expect(state(dir)).toMatchObject({
          watermark: 0,
          losses: 0,
          journal: 0,
          intent: { phase: 'RESERVED' },
        });
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
  },
  20_000,
);

actual(
  'W04B-R5 rejects impossible retained terminal effect cardinality',
  async () => {
    const trade = {
      id: 'trade-r5',
      identity: 'trade-r5',
      sessionId: 'fixture',
      correlationId: 'fixture',
      provider: 'synthetic',
      feed: 'fixture',
      symbol: 'SPY',
      kind: 'trade',
      tape: 'A',
      observedAt: base.observedAt,
      receivedAt: base.receivedAt,
      tradeId: 'r5',
      price: '12',
      size: '1',
      exchange: 'V',
      conditions: [],
    };
    for (const { items, minimum, maximum } of [
      { items: [quote(701)], minimum: 2, maximum: 3 },
      {
        items: [quote(701), { ...quote(702), sessionId: 'prior-session' }, trade],
        minimum: 5,
        maximum: 8,
      },
    ]) {
      const dir = fixture();
      const { host, action } = await reserveKnownLoss(dir, items, []);
      try {
        await inspectReplacement(host);
        const result = await recoveryReply(host, action);
        expect(result.result).toBe('KNOWN_LOSS_RECOVERY');
        const original = readRetainedSettlement(result.terminal, true);
        if (original.v !== 3) throw new Error('Missing known-loss terminal');
        expect(original.effects).toBe(minimum);
        expect(original.groups).toBe(items.length);
        await stop(host);
        const { seal, ...body } = original;
        expect(seal).toHaveLength(64);
        // Only the terminal is changed. Catalog-verified loss rows stay authoritative.
        for (const effects of [minimum, minimum - 1, maximum + 1, maximum]) {
          const possible = effects >= minimum && effects <= maximum;
          const changed = { ...body, effects };
          const terminalSeal = createHash('sha256').update(JSON.stringify(changed)).digest('hex');
          const db = new DatabaseSync(join(dir, leaf));
          try {
            db.prepare('UPDATE durable_last SET body=? WHERE slot=1').run(
              JSON.stringify({ ...changed, seal: terminalSeal }),
            );
          } finally {
            db.close();
          }
          const stable = fileDigest(dir);
          const report = await inspectReplacement(host);
          expect(report.inspection).toMatchObject(
            possible ? { status: 'AVAILABLE', watermark: 1 } : { status: 'UNAVAILABLE' },
          );
          const accounting = host.observationStatus;
          expect((await recoveryReply(host, action)).result).toBe(
            possible ? 'PREVIOUSLY_SETTLED' : 'REFUSED',
          );
          expect(host.observationStatus).toEqual(accounting);
          await stop(host);
          expect(fileDigest(dir)).toBe(stable);
          const dbAfter = new DatabaseSync(join(dir, leaf), { readOnly: true });
          try {
            expect(
              dbAfter.prepare('SELECT watermark FROM durable_generation').get()?.watermark,
            ).toBe(1);
            expect(
              dbAfter
                .prepare(
                  'SELECT session_id, symbol, kind, count FROM observation_losses ORDER BY id',
                )
                .all(),
            ).toEqual(
              items.map((item) => ({
                session_id: item.sessionId,
                symbol: item.symbol,
                kind: item.kind,
                count: 1,
              })),
            );
          } finally {
            dbAfter.close();
          }
        }
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
  },
  35_000,
);

actual(
  'W04B-R5 preserves existing-gap recovery chronology at full precision',
  async () => {
    const at = '2026-12-04T14:10:00Z';
    const oldDetection = '2026-12-04T14:20:00Z';
    const cases = [
      [oldDetection, '2026-12-04T14:20:01Z', at],
      [
        '2026-12-04T14:10:00.00000000012Z',
        '2026-12-04T14:09:59.99999999999Z',
        '2026-12-04T14:09:59.99999999999Z',
      ],
      [
        '2026-12-04T14:09:59.99999999990Z',
        '2026-12-04T14:09:59.99999999999Z',
        '2026-12-04T14:09:59.99999999990Z',
      ],
      [
        '2026-12-04T14:10:00.00000000000Z',
        '2026-12-04T14:10:00.000000000Z',
        '2026-12-04T14:10:00.00000000000Z',
        '2026-12-04T14:10:00.00000000000Z',
      ],
      [null, '2026-12-04T14:10:00.00000000001Z', at],
    ] as const;
    for (const [started, received, expected, detection = oldDetection] of cases) {
      const dir = fixture();
      const original = [
        2,
        'SPY',
        'quote',
        started,
        null,
        'prior reason',
        'disconnected',
        detection,
        null,
        null,
        0,
      ];
      const input = { ...quote(711), observedAt: '2026-12-04T14:02:00Z', receivedAt: received };
      const seed: Effect[] =
        started === null
          ? []
          : [{ table: 'gaps', operation: 'INSERT', input: null, before: null, after: original }];
      const { host, action } = await reserveKnownLoss(dir, [input], seed);
      try {
        await inspectReplacement(host);
        const reply = await recoveryReply(host, action);
        expect(reply.result).toBe('KNOWN_LOSS_RECOVERY');
        const terminal = readRetainedSettlement(reply.terminal, true);
        expect(terminal).toMatchObject({ v: 3, effects: 2 });
        const expectedRow = [
          2,
          'SPY',
          'quote',
          expected,
          null,
          started === null ? 'storage_failure' : 'prior reason',
          'storage_failure',
          started === null ? at : detection,
          null,
          null,
          1,
        ];
        const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
        try {
          expect(Object.values(db.prepare('SELECT * FROM gaps WHERE id=2').get() ?? {})).toEqual(
            expectedRow,
          );
          const digest = db
            .prepare("SELECT digest FROM guard_catalog WHERE table_name='gaps' AND row_key='[2]'")
            .get()?.digest;
          if (!(digest instanceof Uint8Array)) throw new Error('Missing catalog digest');
          expect(Buffer.from(digest).toString('hex')).toBe(hashDurableImage('gaps', expectedRow));
          expect(db.prepare('SELECT gap_id,first_received FROM observation_losses').get()).toEqual({
            gap_id: 2,
            first_received: received,
          });
          const expectedEffects: readonly [number, Effect][] = [
            [
              0,
              {
                table: 'gaps',
                operation: started === null ? 'INSERT' : 'UPDATE',
                input: null,
                before: started === null ? null : original,
                after: expectedRow,
              },
            ],
            [
              3,
              {
                table: 'observation_losses',
                operation: 'INSERT',
                input: null,
                before: null,
                after: [
                  1,
                  2,
                  'fixture',
                  'SPY',
                  'quote',
                  1,
                  input.observedAt,
                  input.observedAt,
                  received,
                  received,
                  'storage_failure',
                  at,
                ],
              },
            ],
          ];
          const commitment = createHash('sha256').update('W04B/stream/2\n');
          commitment.update(
            JSON.stringify([
              action.generation,
              action.sequence,
              action.batch,
              action.digest,
              action.binding,
              action.authorization,
              action.groupSeal,
              at,
            ]) + '\n',
          );
          for (const [slot, effect] of expectedEffects) {
            const [table, operation, , key, old, next] = referenceEffect(effect, hashDurableImage);
            commitment.update(JSON.stringify([slot, table, operation, key, old, next]) + '\n');
          }
          expect(terminal).toMatchObject({ effect: commitment.digest('hex') });
        } finally {
          db.close();
        }
        const config = loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_SYMBOLS: 'SPY' });
        const items = normalizeFrame(
          decodeFrame(
            '[{"T":"q","S":"SPY","z":"A","bp":10,"ap":11,"bs":1,"as":1,"bx":"V","ax":"V","c":[],"t":"2026-12-04T14:02:00Z"}]',
          ),
          new Set(['SPY']),
          'fixture',
          received,
        ).observations;
        await withReceiptMonitorFixture(
          config,
          ({ path, reopen }) => {
            const store = reopen();
            store.sessionStarted('fixture', at);
            store.sessionReady('fixture', at);
            const ledger = store.receiptFixture;
            if (!ledger) throw new Error('Missing reference ledger');
            const intent = ledger.reserve(ledger.activate(), 1, items);
            const replacement = reopen().receiptFixture;
            if (!replacement) throw new Error('Missing reference replacement');
            const referenceDb = new DatabaseSync(path);
            try {
              if (started !== null)
                referenceDb
                  .prepare(
                    "UPDATE gaps SET started=?,detected=?,reason='prior reason' WHERE symbol='SPY' AND kind='quote' AND resumed IS NULL",
                  )
                  .run(started, detection);
              replacement.settle(intent);
              const row = referenceDb
                .prepare(
                  "SELECT started,detected,reason,latest_reason FROM gaps WHERE symbol='SPY' AND kind='quote' AND resumed IS NULL",
                )
                .get();
              expect(compareUtcTimestamps(String(row?.started), expected)).toBe(0);
              expect(compareUtcTimestamps(String(row?.detected), String(expectedRow[7]))).toBe(0);
              if (started !== null) expect(row?.reason).toBe('prior reason');
              expect(row?.latest_reason).toBe('storage_failure');
            } finally {
              referenceDb.close();
            }
          },
          () => at,
        );
        expect((await recoveryReply(host, action)).terminal).toBe(reply.terminal);
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
  },
  40_000,
);

actual(
  'W04C reconciles surviving-host committed and known-loss accounting exactly once',
  async () => {
    for (const outcome of ['COMMITTED', 'KNOWN_LOSS'] as const) {
      const dir = fixture();
      const { host, action } =
        outcome === 'COMMITTED'
          ? {
              host: (await recoveryAt(dir, 'EFFECTS', 0, undefined, true)).host,
              action: committedAction(dir),
            }
          : await reserveKnownLoss(dir, [quote(761), quote(762)], [], 0, undefined, true);
      try {
        await inspectReplacement(host);
        const identity = host.hostRecoveryAccounting?.epoch;
        if (!identity) throw new Error('Missing host epoch');
        const before = host.observationStatus;
        expect(before).toMatchObject({
          admitted: 3n,
          abandoned: 1n,
          uncertain: 2n,
          durableAcknowledged: 0n,
          durableKnownLoss: 0n,
        });
        const unavailable = await recoveryReply(host, { ...action, digest: '0'.repeat(64) });
        expect(host.reconcileHostAccounting(identity.id, unavailable)).toBe('REFUSED');
        expect(host.observationStatus).toEqual(before);
        const first = await recoveryReply(host, action);
        const repeat = await recoveryReply(host, action);
        expect(repeat.result).toBe('PREVIOUSLY_SETTLED');
        expect(host.reconcileHostAccounting(identity.id, first)).toBe('REFUSED');
        expect(host.reconcileHostAccounting(randomUUID(), repeat)).toBe('REFUSED');
        expect(host.reconcileHostAccounting(identity.id, { ...repeat })).toBe('REFUSED');
        expect(host.observationStatus).toEqual(before);
        expect(host.reconcileHostAccounting(identity.id, repeat)).toBe('RECONCILED');
        const after = host.observationStatus;
        expect(after).toMatchObject({
          admitted: 3n,
          abandoned: 1n,
          uncertain: 0n,
          durableAcknowledged: outcome === 'COMMITTED' ? 2n : 0n,
          durableInserted: outcome === 'COMMITTED' ? 2n : 0n,
          durableKnownLoss: outcome === 'KNOWN_LOSS' ? 2n : 0n,
          pendingSettlement: undefined,
          encodedBytes: 0,
        });
        expect(after.admitted).toBe(
          BigInt(after.queued + after.forming + after.inFlight + after.childReceived) +
            after.uncertain +
            after.durableAcknowledged +
            after.durableKnownLoss +
            after.abandoned +
            after.rejectedDispatch +
            after.syntheticCompleted,
        );
        expect(host.reconcileHostAccounting(identity.id, repeat)).toBe('ALREADY_RECONCILED');
        expect(host.observationStatus).toEqual(after);
        expect(host.hostRecoveryAccounting.phase).toBe('ELIGIBILITY_REBASELINE_PENDING');
        expect(host.hostRecoveryAccounting.nextDurableSequence).toBe(2);
        expect(host.admitObservation(quote(763))).toBe('UNAVAILABLE');
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
  },
  35_000,
);

actual(
  'W04C opens a fresh whole-host epoch without inferring volatile counts',
  async () => {
    const dir = fixture();
    const prior = (await recoveryAt(dir, 'EFFECTS', 0, undefined, true)).host;
    const action = committedAction(dir);
    const fresh = launch(dir, 'normal', false, 0, undefined, [], 'whole-host').host;
    try {
      expect(fresh.start()).toBe(false);
      await inspectReplacement(fresh);
      const accounting = fresh.hostRecoveryAccounting;
      if (!accounting) throw new Error('Missing accounting epoch');
      expect(accounting.epoch.id).not.toBe(prior.hostRecoveryAccounting?.epoch.id);
      expect(accounting).toMatchObject({
        priorVolatileAccounting: 'UNAVAILABLE',
        externalLoss: 'UNKNOWN',
        historical: { watermark: 0, unresolved: { outcome: 'COMMITTED' } },
      });
      const confirmation = await recoveryReply(fresh, action);
      expect(confirmation.result).toBe('COMMITTED_RECOVERY');
      expect(fresh.reconcileHostAccounting(accounting.epoch.id, confirmation)).toBe('RECONCILED');
      expect(fresh.hostRecoveryAccounting.historical).toMatchObject({
        watermark: 1,
        retainedTerminal: confirmation.terminal,
        unresolved: null,
      });
      expect(fresh.observationStatus).toMatchObject({
        admitted: 0n,
        durableAcknowledged: 0n,
        durableKnownLoss: 0n,
      });
      await stop(fresh);
      const replacement = launch(dir, 'normal', false, 0, undefined, [], 'whole-host').host;
      try {
        await inspectReplacement(replacement);
        expect(replacement.hostRecoveryAccounting?.epoch.id).not.toBe(accounting.epoch.id);
        expect(replacement.hostRecoveryAccounting?.historical).toMatchObject({
          watermark: 1,
          retainedTerminal: confirmation.terminal,
        });
        expect(replacement.observationStatus).toMatchObject({
          admitted: 0n,
          durableAcknowledged: 0n,
          durableKnownLoss: 0n,
        });
      } finally {
        if (replacement.awaitingExit) await stop(replacement);
      }
    } finally {
      if (fresh.awaitingExit) await stop(fresh);
      if (prior.awaitingExit) await stop(prior);
      rmSync(dir, { recursive: true });
    }
  },
  25_000,
);

actual(
  'W04C whole-host termination leaves volatile-only input counts unavailable',
  async () => {
    const directory = fixture();
    const addon = process.env.TD_QUALIFICATION_OWNER_ADDON;
    if (!addon) throw new Error('Missing qualification addon');
    const marker = join(directory, 'whole-host-barrier.json');
    const script = `
import { spawn } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
import { PersistenceChildController } from ${JSON.stringify(new URL('../../dist/infrastructure/persistence/child-controller.js', import.meta.url).href)};
import { observationLimits } from ${JSON.stringify(new URL('../../dist/infrastructure/persistence/observation-protocol.js', import.meta.url).href)};
let childPid;
const controller=new PersistenceChildController(
  {directory:${JSON.stringify(directory)},executable:process.execPath,addon:${JSON.stringify(addon)},
    settlementQualification:true,accountingRecoveryQualification:'surviving'},
  undefined,
  {
    launch(spec){const child=spawn(spec.executable,[spec.entry,...spec.args],
      {cwd:spec.cwd,env:spec.env,windowsHide:true,stdio:['pipe','pipe','pipe']});childPid=child.pid;return child;},
    schedule(callback,milliseconds){
      if(milliseconds===observationLimits.flushMs)return ()=>{};
      const timer=setTimeout(callback,milliseconds);return ()=>clearTimeout(timer);
    },
  },
);
if(!controller.start())throw new Error('Host failed to start');
while(controller.state!=='READY'){
  if(controller.state==='FAILED')throw new Error(controller.failure);
  await new Promise(resolve=>setImmediate(resolve));
}
for(const item of ${JSON.stringify([quote(771), quote(772)])}){
  if(controller.admitObservation(item)!=='ACCEPTED')throw new Error('Intake refused');
}
if(controller.observationStatus.queued!==2||controller.observationStatus.inFlight!==0)throw new Error('Unexpected dispatch');
const barrier=${JSON.stringify(marker)};
writeFileSync(barrier+'.tmp',JSON.stringify({childPid,epoch:controller.hostRecoveryAccounting.epoch.id}));
renameSync(barrier+'.tmp',barrier);
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);
`;
    const hostProcess = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let hostError = '';
    hostProcess.stderr.on('data', (chunk: Buffer) => {
      hostError += chunk.toString();
    });
    const replacement = launch(directory, 'normal', false, 0, undefined, [], 'whole-host').host;
    try {
      await until(() => existsSync(marker) || hostProcess.exitCode !== null);
      expect(existsSync(marker), hostError).toBe(true);
      const info = JSON.parse(readFileSync(marker, 'utf8')) as { childPid: number; epoch: string };
      expect(info.childPid).toBeGreaterThan(0);
      const exited = once(hostProcess, 'exit');
      expect(hostProcess.kill('SIGKILL')).toBe(true);
      await exited;
      await until(() => {
        try {
          process.kill(info.childPid, 0);
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
          throw error;
        }
      });
      await inspectReplacement(replacement);
      expect(replacement.hostRecoveryAccounting?.epoch.id).not.toBe(info.epoch);
      expect(replacement.hostRecoveryAccounting).toMatchObject({
        priorVolatileAccounting: 'UNAVAILABLE',
        externalLoss: 'UNKNOWN',
        historical: { generation: null, watermark: 0, retainedTerminal: null, unresolved: null },
      });
      expect(replacement.observationStatus).toMatchObject({
        admitted: 0n,
        queued: 0,
        abandoned: 0n,
        durableKnownLoss: 0n,
      });
    } finally {
      if (hostProcess.exitCode === null && hostProcess.signalCode === null) {
        const exited = once(hostProcess, 'exit');
        if (hostProcess.kill('SIGKILL')) await exited;
      }
      if (replacement.awaitingExit) await stop(replacement);
      rmSync(directory, { recursive: true });
    }
  },
  25_000,
);

actual(
  'W04C-R1 separates durable generation from replacement transport and rejects stale dispatch',
  async () => {
    const directory = fixture();
    const { host } = await recoveryAt(directory, 'EFFECTS', 0, undefined, true);
    try {
      const action = committedAction(directory);
      const report = await inspectReplacement(host);
      expect(report.launch).not.toBe(action.generation);
      expect(report.inspection).toMatchObject({
        status: 'AVAILABLE',
        generation: action.generation,
        watermark: 0,
        unresolved: { batch: { generation: action.generation, sequence: 1 } },
      });
      expect(host.hostRecoveryAccounting?.nextDurableSequence).toBeNull();
      const result = await recoveryReply(host, action);
      expect(result.result).toBe('COMMITTED_RECOVERY');
      expect(readRetainedSettlement(result.terminal, true)).toMatchObject({
        generation: action.generation,
        sequence: 1,
      });
      const identity = host.hostRecoveryAccounting?.epoch;
      if (!identity) throw new Error('Missing accounting epoch');
      expect(host.reconcileHostAccounting(identity.id, result)).toBe('RECONCILED');
      expect(host.hostRecoveryAccounting.nextDurableSequence).toBe(2);
      expect(host.admitObservation(quote(788))).toBe('UNAVAILABLE');
    } finally {
      if (host.awaitingExit) await stop(host);
      rmSync(directory, { recursive: true });
    }

    const settledDirectory = fixture();
    const normal = (await recoveryAt(settledDirectory, 'SETTLED', 0, undefined, true)).host;
    try {
      const last = state(settledDirectory).last;
      if (!last) throw new Error('Missing normal settlement');
      const report = await inspectReplacement(normal);
      expect(report.launch).not.toBe(last.generation);
      expect(report.inspection).toMatchObject({
        status: 'AVAILABLE',
        generation: last.generation,
        watermark: 1,
        unresolved: null,
      });
      const before = normal.observationStatus;
      expect(before).toMatchObject({ durableAcknowledged: 2n, durableInserted: 2n, uncertain: 0n });
      const confirmation = await recoveryReply(normal, {
        kind: 'RECONCILE',
        authorization: randomUUID(),
        generation: last.generation,
        sequence: last.sequence,
        digest: last.digest,
        count: last.count,
        bytes: last.bytes,
        receipt: last.receipt,
        binding: last.binding,
        seal: last.seal,
      });
      const epoch = normal.hostRecoveryAccounting?.epoch;
      if (!epoch) throw new Error('Missing accounting epoch');
      expect(confirmation.result).toBe('PREVIOUSLY_SETTLED');
      expect(normal.reconcileHostAccounting(epoch.id, confirmation)).toBe('RECONCILED');
      expect(normal.observationStatus).toMatchObject({
        durableAcknowledged: 2n,
        durableInserted: 2n,
        uncertain: 0n,
        pendingSettlement: undefined,
      });
      expect(normal.hostRecoveryAccounting.nextDurableSequence).toBe(2);
      expect(normal.admitObservation(quote(789))).toBe('UNAVAILABLE');
    } finally {
      if (normal.awaitingExit) await stop(normal);
      rmSync(settledDirectory, { recursive: true });
    }
    for (const mode of ['stale', 'v2', 'generation', 'sequence'] as const) {
      const dir = fixture();
      const launchIdentity = randomUUID();
      const batchGeneration = randomUUID();
      const addon = process.env.TD_QUALIFICATION_OWNER_ADDON;
      if (!addon) throw new Error('Missing addon');
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(
            new URL('../../dist/infrastructure/persistence/child-entry.js', import.meta.url),
          ),
          launchIdentity,
          String(process.pid),
          dir,
          addon,
          'settlement',
          batchGeneration,
        ],
        { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
      );
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      try {
        await until(() => output.includes('"READY"') || child.exitCode !== null);
        expect(output).toContain('"READY"');
        const generation = mode === 'generation' ? randomUUID() : batchGeneration;
        const transport =
          mode === 'stale' ? randomUUID() : mode === 'v2' ? undefined : launchIdentity;
        const closed = once(child, 'close');
        child.stdin.write(
          encodeDispatch(
            process.pid,
            generation,
            mode === 'sequence' ? 2 : 1,
            [encodeObservation(quote(787))],
            transport,
          ).frame,
        );
        expect((await closed)[0]).toBe(1);
        expect(output).toContain('PROTOCOL_REJECTED');
        expect(state(dir)).toMatchObject({ watermark: 0, observations: 0, intent: null });
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const closed = once(child, 'close');
          if (child.kill('SIGKILL')) await closed;
        }
        rmSync(dir, { recursive: true });
      }
    }
  },
  25_000,
);

actual(
  'W04C-R2 reproduces reservation exhaustion from sixteen accepted wide gap witnesses',
  async () => {
    for (const groups of [15, 16]) {
      const directory = fixture();
      const seededAt = '2026-12-04T14:01:30Z';
      const entries = Array.from({ length: groups }, (_, index) => {
        const symbol = 'S' + String(index);
        const image = [
          2 + index,
          symbol,
          'quote',
          seededAt,
          null,
          '',
          'disconnected',
          seededAt,
          null,
          null,
          1,
        ];
        const padding = 16384 - Buffer.byteLength(JSON.stringify(image));
        image[5] = '"'.repeat(Math.floor(padding / 2)) + 'a'.repeat(padding % 2);
        return { image, item: { ...quote(800 + index), symbol } };
      });
      const seeds: Effect[] = entries.map(({ image }) => ({
        table: 'gaps',
        operation: 'INSERT',
        input: null,
        before: null,
        after: image,
      }));
      const { host } = launch(directory, 'normal', true, 0, undefined, seeds);
      try {
        await start(host);
        expect(
          entries.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry.image)), 0),
        ).toBe(groups * 16384);
        const before = fileDigest(directory);
        for (const { item } of entries) observe(host, item);
        if (groups === 15) {
          await waitSettled(host, 15n);
          expect(state(directory)).toMatchObject({
            observations: 15,
            watermark: 1,
            intent: null,
            losses: 0,
          });
          continue;
        }
        await until(() => host.state === 'FAILED' && !host.awaitingExit);
        expect(host.failure).toBe('DATABASE_REJECTED');
        expect(fileDigest(directory)).toBe(before);
        expect(state(directory)).toMatchObject({
          observations: 0,
          watermark: 0,
          intent: null,
          losses: 0,
        });
        await inspectReplacement(host);
        expect(host.recoveryInspection?.inspection).toMatchObject({
          status: 'AVAILABLE',
          watermark: 0,
          unresolved: null,
        });
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(directory, { recursive: true });
      }
    }
  },
  25_000,
);

function compactGapBatch(channels: number, fresh: boolean) {
  const seededAt = '2026-12-04T14:01:30Z';
  const entries = Array.from({ length: channels }, (_, index) => {
    const symbol = 'S' + String(Math.floor(index / 2));
    const kind = index % 2 === 0 ? 'quote' : 'trade';
    const image = [
      2 + index,
      symbol,
      kind,
      seededAt,
      null,
      '',
      'process_interruption',
      seededAt,
      null,
      null,
      1,
    ];
    const padding = 16384 - Buffer.byteLength(JSON.stringify(image));
    image[5] = '"'.repeat(Math.floor(padding / 2)) + 'a'.repeat(padding % 2);
    const time = fresh ? '2026-12-04T14:03:00Z' : base.observedAt;
    const receipt = fresh ? '2026-12-04T14:03:01Z' : base.receivedAt;
    const id = String(910 + index);
    const item =
      kind === 'quote'
        ? { ...quote(910 + index), symbol, observedAt: time, receivedAt: receipt }
        : {
            id: 'row-' + id,
            identity: 'identity-' + id,
            sessionId: 'fixture',
            correlationId: 'fixture',
            provider: 'synthetic',
            feed: 'fixture',
            symbol,
            kind,
            tape: 'A',
            observedAt: time,
            receivedAt: receipt,
            tradeId: id,
            price: '12',
            size: '1',
            exchange: 'V',
            conditions: [],
          };
    return { image, item };
  });
  const seed: Effect[] = entries.map(({ image }) => ({
    table: 'gaps',
    operation: 'INSERT',
    input: null,
    before: null,
    after: image,
  }));
  return { entries, seed };
}

actual(
  'W04C-R3 verifies compact gap evidence through compiled reservation and recovery phases',
  async () => {
    for (const phase of [
      'BEFORE_RESERVATION',
      'RESERVED',
      'EXECUTING',
      'IN_EFFECTS',
      'EFFECTS',
      'IN_SETTLEMENT',
      'SETTLED',
      'normal',
    ] as const) {
      const directory = fixture();
      const committed = phase === 'EFFECTS' || phase === 'IN_SETTLEMENT';
      const { entries, seed } = compactGapBatch(
        phase === 'normal' ? 60 : 16,
        committed || phase === 'IN_EFFECTS' || phase === 'SETTLED',
      );
      const { host, child, marker, data } = launch(
        directory,
        phase,
        true,
        0,
        undefined,
        seed,
        undefined,
        true,
      );
      try {
        await start(host);
        if (phase === 'normal') {
          const inputs = entries.map(({ item }) => ({ ...item, conditions: [''] }));
          for (const { item } of entries.slice(0, 40))
            inputs.push({
              ...item,
              id: item.id + '-shared',
              identity: item.identity + '-shared',
              conditions: [''],
            });
          const size = () => Buffer.byteLength('[' + inputs.map(encodeObservation).join(',') + ']');
          const headroom = 512 * 1024 - size();
          for (const [ordinal, item] of inputs.entries())
            item.conditions = [
              'x'.repeat(
                Math.floor(headroom / inputs.length) + Number(ordinal < headroom % inputs.length),
              ),
            ];
          expect(size()).toBe(512 * 1024);
          expect(inputs).toHaveLength(100);
          for (const input of inputs) observe(host, input);
          await waitSettled(host, 100n);
          expect(state(directory)).toMatchObject({ watermark: 1, observations: 100, intent: null });
          const sample = JSON.parse(readFileSync(data, 'utf8').trim()) as {
            combinedEvidenceBytes: number;
            childRss: number;
          };
          expect(sample.combinedEvidenceBytes).toBeLessThan(256 * 1024);
          console.info(
            'W04C-R3 maximal input reservation',
            JSON.stringify({
              inputBytes: size(),
              count: 100,
              groups: 60,
              evidenceBytes: sample.combinedEvidenceBytes,
              rss: sample.childRss,
            }),
          );
          const trade = entries.find(
            ({ item }) => item.symbol === 'S0' && item.kind === 'trade',
          )?.item;
          if (trade?.kind !== 'trade') throw new Error('Missing qualification trade');
          const eligible = {
            ...trade,
            id: 'r3-fresh',
            identity: 'r3-fresh',
            tradeId: 'fresh',
            observedAt: '2026-12-04T14:03:00Z',
            receivedAt: '2026-12-04T14:03:01Z',
          };
          const crossing = {
            ...trade,
            id: 'r3-crossing',
            identity: 'r3-crossing',
            tradeId: 'crossing',
            price: '10',
            observedAt: '2026-12-04T14:04:00Z',
            receivedAt: '2026-12-04T14:04:01Z',
          };
          observe(host, eligible);
          await waitSettled(host, 101n);
          const db = new DatabaseSync(join(directory, leaf), { readOnly: true });
          try {
            expect(db.prepare('SELECT trigger_id FROM conditions').all()).toEqual([]);
            expect(
              db.prepare("SELECT armed FROM condition_state WHERE symbol='S0'").get()?.armed,
            ).toBe(1);
            observe(host, crossing);
            await waitSettled(host, 102n);
            expect(db.prepare('SELECT trigger_id,direction FROM conditions').all()).toEqual([
              { trigger_id: 'r3-crossing', direction: 'below' },
            ]);
            expect(
              db.prepare("SELECT resumed FROM gaps WHERE symbol='S0' AND kind='trade'").get()
                ?.resumed,
            ).toBe('2026-12-04T14:03:01.000000000Z');
          } finally {
            db.close();
          }
          continue;
        }
        for (const { item } of entries) observe(host, item);
        await until(() => existsSync(marker) || host.state === 'FAILED');
        expect(host.state, phase + ' ' + (host.failure ?? '')).toBe('READY');
        const stopped = once(child(), 'exit');
        expect(child().kill('SIGKILL')).toBe(true);
        await stopped;
        if (phase === 'BEFORE_RESERVATION' || phase === 'SETTLED') {
          const stored = state(directory);
          expect(stored).toMatchObject({
            intent: null,
            watermark: phase === 'SETTLED' ? 1 : 0,
            observations: phase === 'SETTLED' ? 16 : 0,
          });
          expect((await inspectReplacement(host)).inspection).toMatchObject({
            status: 'AVAILABLE',
            unresolved: null,
            watermark: phase === 'SETTLED' ? 1 : 0,
          });
          if (phase === 'SETTLED') {
            const last = stored.last;
            if (!last) throw new Error('Missing retained settlement');
            const reply = await recoveryReply(host, {
              kind: 'RECONCILE',
              authorization: randomUUID(),
              generation: last.generation,
              sequence: last.sequence,
              digest: last.digest,
              count: last.count,
              bytes: last.bytes,
              receipt: last.receipt,
              binding: last.binding,
              seal: last.seal,
            });
            expect(reply.result).toBe('PREVIOUSLY_SETTLED');
          }
          continue;
        }
        if (phase === 'IN_EFFECTS') expect(state(directory).observations).toBe(0);
        const { intent } = state(directory);
        if (!intent) throw new Error('Missing compact reservation');
        const evidence = JSON.parse(intent.plan) as { version: number; witnesses: unknown[][] };
        expect(evidence.version).toBe(4);
        const gaps = evidence.witnesses.filter((w) => w[0] === 'gaps');
        expect(gaps).toHaveLength(16);
        if (phase === 'RESERVED') {
          const input = entries.map(({ item }) => item) as Parameters<
            typeof validateReservationPlan
          >[0];
          expect(() =>
            validateReservationPlan(
              input,
              intent.batch,
              intent.seal,
              intent.plan,
              intent.lossGroups,
              3,
            ),
          ).toThrow();
          for (const fault of ['leaf', 'latest leaf', 'identity', 'time', 'storage', 'version']) {
            const changed = structuredClone(evidence);
            const record = changed.witnesses.find((w) => w[0] === 'gaps');
            const image: unknown = record?.[4];
            if (!Array.isArray(image)) throw new Error('Missing compact witness');
            if (fault === 'leaf') image[5] = Buffer.alloc(32).toString('base64');
            if (fault === 'latest leaf') image[6] = Buffer.alloc(32).toString('base64');
            if (fault === 'identity') image[0] = 9999;
            if (fault === 'time') image[7] = '2026-12-04T00:00:00Z';
            if (fault === 'storage') image[0] = '2';
            if (fault === 'version') changed.version = 5;
            expect(() =>
              validateReservationPlan(
                input,
                intent.batch,
                intent.seal,
                JSON.stringify(changed),
                intent.lossGroups,
                4,
              ),
            ).toThrow();
          }
        }

        expect(gaps.every((w) => Buffer.byteLength(JSON.stringify(w)) <= 358)).toBe(true);
        expect(Buffer.byteLength(intent.plan) + Buffer.byteLength(intent.lossGroups)).toBeLessThan(
          24_000,
        );
        console.info(
          'W04C-R3 compact reservation',
          phase,
          Buffer.byteLength(intent.plan) + Buffer.byteLength(intent.lossGroups),
        );
        const report = await inspectReplacement(host);
        expect(report).toMatchObject({
          schema: 7,
          evidenceVersion: 4,
          inspection: {
            status: 'AVAILABLE',
            unresolved: {
              outcome:
                phase === 'RESERVED' ? 'NOT_COMMITTED' : !committed ? 'AMBIGUOUS' : 'COMMITTED',
            },
          },
        });
        if (committed) {
          const action = committedAction(directory);
          const reply = await recoveryReply(host, action);
          expect(reply.result).toBe('COMMITTED_RECOVERY');
          expect((await recoveryReply(host, action)).result).toBe('PREVIOUSLY_SETTLED');
          const db = new DatabaseSync(join(directory, leaf), { readOnly: true });
          try {
            const closed = db
              .prepare('SELECT id,reason,resumed FROM gaps WHERE id>=2 ORDER BY id')
              .all();
            expect(closed.map((row) => [row.id, row.reason, row.resumed])).toEqual(
              entries.map(({ image }) => [image[0], image[5], '2026-12-04T14:03:01.000000000Z']),
            );
            expect(
              db
                .prepare(
                  "SELECT count(*) AS n FROM observations WHERE eligibility='STATE_ELIGIBLE'",
                )
                .get()?.n,
            ).toBe(16);
          } finally {
            db.close();
          }
        } else {
          const action = {
            kind: 'SETTLE_KNOWN_LOSS',
            ...intent,
            authorization: randomUUID(),
            watermark: 0,
            groupSeal: createHash('sha256').update(intent.lossGroups).digest('hex'),
            at: '2026-12-04T14:10:00Z',
          } as const;
          const command = {
            kind: action.kind,
            generation: action.generation,
            sequence: action.sequence,
            batch: action.batch,
            binding: action.binding,
            digest: action.digest,
            count: action.count,
            bytes: action.bytes,
            authorization: action.authorization,
            watermark: action.watermark,
            groupSeal: action.groupSeal,
            at: action.at,
          };
          const reply = await recoveryReply(host, command);
          expect(reply.result).toBe(phase === 'RESERVED' ? 'KNOWN_LOSS_RECOVERY' : 'REFUSED');
          if (phase === 'RESERVED') {
            expect((await recoveryReply(host, command)).result).toBe('PREVIOUSLY_SETTLED');
            expect(readRetainedSettlement(reply.terminal, true)).toMatchObject({
              v: 3,
              count: 16,
              groups: 16,
              effects: 32,
            });
            await stop(host);
            expect((await inspectReplacement(host)).inspection).toMatchObject({
              status: 'AVAILABLE',
              watermark: 1,
              unresolved: null,
            });
          }
        }
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(directory, { recursive: true });
      }
    }
  },
  55_000,
);

function combinedWorkload(sample: 'wide-closures' | 'mixed' | 'duplicates') {
  const { entries, seed } = compactGapBatch(60, sample === 'wide-closures');
  const duplicateCount = sample === 'mixed' ? 40 : sample === 'duplicates' ? 100 : 0;
  const duplicates = Array.from({ length: duplicateCount }, (_, index) => {
    const entry = entries[index % 60];
    if (!entry) throw new Error('Missing input channel');
    const item = {
      ...entry.item,
      id: 'prior-' + String(index),
      identity: 'prior-identity-' + String(index),
    };
    const canonical = encodeObservation({ ...item, correlationId: '"'.repeat(3700) });
    const padding = 8192 - Buffer.byteLength(canonical);
    const payload = canonical + '\t '.repeat(Math.floor(padding / 2)) + ' '.repeat(padding % 2);
    const image = [
      item.id,
      item.identity,
      item.symbol,
      item.kind,
      item.observedAt,
      item.receivedAt,
      payload,
      'HISTORY_ONLY',
      'OBSERVATION_NOT_AFTER_RECOVERY_BOUNDARY',
      1,
    ];
    expect(Buffer.byteLength(JSON.stringify(image))).toBeLessThanOrEqual(16384);
    return { item, image };
  });
  const history: Effect[] = duplicates.map(({ image }) => ({
    table: 'observations',
    operation: 'INSERT',
    before: null,
    after: image,
    input: null,
  }));
  const inputs = [
    ...(sample === 'duplicates' ? [] : entries.map((x) => x.item)),
    ...duplicates.map((x) => x.item),
  ];

  return { entries, seed, history, inputs, duplicates, duplicateCount };
}

actual(
  'W04C-R3 measures combined compact workloads against remaining evidence budgets',
  async () => {
    for (const sample of ['wide-closures', 'mixed', 'duplicates'] as const) {
      const dir = fixture();
      const { entries, seed, history, inputs, duplicates, duplicateCount } =
        combinedWorkload(sample);
      const { host } = launch(
        dir,
        'normal',
        true,
        0,
        undefined,
        [...seed, ...history],
        undefined,
        true,
      );
      try {
        await start(host);
        const baseline = fileDigest(dir);
        const inputBytes = Buffer.byteLength(
          JSON.stringify(inputs.map((item) => JSON.parse(encodeObservation(item)) as unknown)),
        );
        const priorBytes = duplicates.reduce((sum, { image }) => {
          const disclosed = discloseWitness('observations', image);
          return sum + Buffer.byteLength(JSON.stringify(disclosed));
        }, 0);
        const gapImageBytes =
          sample === 'wide-closures'
            ? entries.reduce((sum, { image, item }) => {
                const after = [...image];
                after[4] = '2026-12-04T14:03:01.000000000Z';
                after[8] = item.sessionId;
                after[9] = '2026-12-04T14:02:30.000000000Z';
                return sum + Buffer.byteLength(JSON.stringify([image, after]));
              }, 0)
            : 0;
        if (sample === 'wide-closures') expect(gapImageBytes).toBeGreaterThan(1024 * 1024);
        else
          expect(priorBytes).toBeGreaterThan(
            sample === 'duplicates' ? 2 * 1024 * 1024 : 512 * 1024,
          );
        console.info(
          'W04C-R3 combined resource sample',
          JSON.stringify({
            sample,
            inputs: inputs.length,
            inputBytes,
            groups: new Set(inputs.map((i) => JSON.stringify([i.sessionId, i.symbol, i.kind])))
              .size,
            priorBytes,
            gapImageBytes,
          }),
        );
        for (const item of inputs) observe(host, item);
        await until(() => host.state === 'FAILED' && !host.awaitingExit);
        expect(host.failure).toBe('DATABASE_REJECTED');
        expect(fileDigest(dir)).toBe(baseline);
        expect(state(dir)).toMatchObject({
          watermark: 0,
          intent: null,
          observations: duplicateCount,
        });
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
  },
  35_000,
);

actual(
  'W04C-R3 refuses compact recovery when the complete live catalog proof is contradictory',
  async () => {
    const directory = fixture();
    const { entries, seed } = compactGapBatch(1, false);
    const { host, child, marker } = launch(
      directory,
      'RESERVED',
      true,
      0,
      undefined,
      seed,
      undefined,
      true,
    );
    try {
      await start(host);
      for (const { item } of entries) observe(host, item);
      await until(() => existsSync(marker) || host.state === 'FAILED');
      expect(host.state, host.failure).toBe('READY');
      const exited = once(child(), 'exit');
      expect(child().kill('SIGKILL')).toBe(true);
      await exited;
      const { intent } = state(directory);
      if (!intent) throw new Error('Missing compact intent');
      const db = new DatabaseSync(join(directory, leaf));
      try {
        expect(
          db
            .prepare(
              "UPDATE guard_catalog SET digest=zeroblob(32) WHERE table_name='gaps' AND row_key='[2]'",
            )
            .run().changes,
        ).toBe(1);
      } finally {
        db.close();
      }
      const before = fileDigest(directory);
      const report = await inspectReplacement(host);
      expect(report.inspection).toMatchObject({
        status: 'AVAILABLE',
        watermark: 0,
        unresolved: { outcome: 'AMBIGUOUS' },
      });
      const result = await recoveryReply(host, {
        kind: 'SETTLE_KNOWN_LOSS',
        generation: intent.generation,
        sequence: intent.sequence,
        batch: intent.batch,
        digest: intent.digest,
        binding: intent.binding,
        count: intent.count,
        bytes: intent.bytes,
        authorization: randomUUID(),
        watermark: 0,
        groupSeal: createHash('sha256').update(intent.lossGroups).digest('hex'),
        at: '2026-12-04T14:10:00Z',
      });
      expect(result.result).toBe('REFUSED');
      expect(host.admitObservation(quote(998))).toBe('UNAVAILABLE');
      expect(fileDigest(directory)).toBe(before);
      expect(state(directory)).toMatchObject({
        watermark: 0,
        observations: 0,
        losses: 0,
        intent: { phase: 'RESERVED' },
      });
    } finally {
      if (host.awaitingExit) await stop(host);
      rmSync(directory, { recursive: true });
    }
  },
  20_000,
);

function exactWideBatch(inputs: ReturnType<typeof combinedWorkload>['inputs']) {
  const batch = [
    ...inputs,
    ...inputs.slice(0, 40).map((item) => ({ ...item, id: item.id + '-shared' })),
  ].map((item) => ({ ...item, correlationId: 'x' }));
  const encodedBytes = () => Buffer.byteLength('[' + batch.map(encodeObservation).join(',') + ']');
  const extra = 512 * 1024 - encodedBytes();
  for (const [index, item] of batch.entries())
    item.correlationId += 'a'.repeat(Math.floor(extra / 100) + Number(index < extra % 100));
  expect(batch).toHaveLength(100);
  expect(encodedBytes()).toBe(524288);
  return batch;
}

actual(
  'W05B-R2 version-selects audit cursors across legacy WAL transition and interruption',
  async () => {
    const ids = ['', 'ordinary-cursor', '[legacy-audit', '[1,[]]', '[0,["row-1"]]', 'é'.repeat(64)];
    const cases = [
      ...ids.map((id) => ({ id, raw: id, cut: false })),
      { id: 'r1-observation', raw: '[7,["observations","row-1"]]', cut: false },
      { id: 'cut-observation', raw: '[legacy-audit', cut: true },
    ];
    for (const { id, raw, cut } of cases) {
      const dir = fixture();
      const initial = launch(dir, 'normal', true, 0, undefined, [], 'surviving', false, true, true);
      const replace = (pause?: string) =>
        launch(
          dir,
          'normal',
          false,
          0,
          pause,
          [],
          'whole-host',
          false,
          true,
          true,
          '2026-12-04T14:20:00Z',
        );
      let active = initial;
      const kill = async () => {
        const exited = once(active.child(), 'exit');
        expect(active.child().kill('SIGKILL')).toBe(true);
        await exited;
      };
      const settleAndResume = async (prior: string, at: string) => {
        await inspectReplacement(active.host);
        const last = state(dir).last;
        if (!last) throw new Error('Missing settled evidence');
        const reply = await recoveryReply(active.host, {
          kind: 'RECONCILE',
          authorization: randomUUID(),
          generation: last.generation,
          sequence: last.sequence,
          digest: last.digest,
          count: last.count,
          bytes: last.bytes,
          binding: last.binding,
          receipt: last.receipt,
          seal: last.seal,
        });
        const epoch = active.host.hostRecoveryAccounting?.epoch.id;
        if (!epoch) throw new Error('Missing accounting epoch');
        expect(active.host.reconcileHostAccounting(epoch, reply)).toBe('RECONCILED');
        const session = randomUUID();
        expect(
          active.host.requestRebaseline({
            operation: randomUUID(),
            authorization: randomUUID(),
            generation: last.generation,
            watermark: last.sequence,
            terminal: last.seal,
            prior,
            session,
            at,
            symbols: ['SPY'],
          }),
        ).toBe(true);
        await until(
          () =>
            active.host.rebaselineConfirmation?.result === 'COMPLETE' ||
            active.host.state === 'FAILED',
        );
        expect(active.host.state, active.host.failure).toBe('READY');
        return session;
      };
      const audit = () => {
        const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
        try {
          return {
            version: db.prepare('PRAGMA user_version').get()?.user_version,
            cursor: db.prepare('SELECT audit FROM wal_maintenance').get()?.audit,
            ids: db
              .prepare('SELECT id FROM observations ORDER BY id')
              .all()
              .map((row) => row.id),
          };
        } finally {
          db.close();
        }
      };
      try {
        await start(initial.host);
        const retained = {
          ...quote(2900),
          id: id || 'initial-observation',
          receivedAt: '2026-12-04T14:29:00Z',
        };
        observe(initial.host, retained);
        await waitSettled(initial.host, 1n);
        await kill();
        const legacy = new DatabaseSync(join(dir, leaf));
        try {
          legacy
            .prepare('INSERT INTO wal_maintenance VALUES(1,?,?,?,?,?,?)')
            .run('', '', '', '', '', raw);
        } finally {
          legacy.close();
        }
        expect(audit()).toMatchObject({ version: 8, cursor: raw, ids: [retained.id] });
        active = replace(cut ? 'IN_WAL_MAINTENANCE' : undefined);
        let session = await settleAndResume('fixture', '2026-12-04T14:10:00Z');
        const started = performance.now();
        observe(active.host, {
          ...quote(2901),
          sessionId: session,
          receivedAt: '2026-12-04T14:12:01Z',
        });
        if (cut) {
          await until(() => existsSync(active.marker) || active.host.state === 'FAILED');
          expect(existsSync(active.marker)).toBe(true);
          await kill();
          expect(audit()).toMatchObject({ version: 8, cursor: raw });
          expect(state(dir).watermark).toBe(2);
          active = replace();
          session = await settleAndResume(session, '2026-12-04T14:15:00Z');
          observe(active.host, {
            ...quote(2902),
            sessionId: session,
            receivedAt: '2026-12-04T14:16:01Z',
          });
        }
        await waitSettled(active.host, 1n);
        expect(audit()).toEqual({ version: 9, cursor: '[1,[]]', ids: [retained.id] });
        const sequence = state(dir).watermark;
        await kill();
        active = replace();
        session = await settleAndResume(session, '2026-12-04T14:17:00Z');
        observe(active.host, {
          ...quote(2903),
          sessionId: session,
          receivedAt: '2026-12-04T14:18:01Z',
        });
        await waitSettled(active.host, 1n);
        expect(audit()).toEqual({ version: 9, cursor: '[2,[]]', ids: [retained.id] });
        expect(state(dir).watermark).toBe(sequence + 1);
        console.info(
          'W05B-R2 audit',
          JSON.stringify({
            cut,
            elapsedMs: performance.now() - started,
            keyBytes: Buffer.byteLength(id),
          }),
        );
      } finally {
        if (active.host.awaitingExit) await stop(active.host);
        rmSync(dir, { recursive: true });
      }
    }
  },
  55000,
);

actual(
  'W05B-R2 denies publication and restoration of contradictory settled receipts',
  async () => {
    const dir = fixture();
    const deleteDir = fixture();
    const stage = mkdtempSync(join(realpathSync.native(tmpdir()), 'td-w05b-stage-'));
    const original = launch(dir, 'normal', true, 0, undefined, [], 'surviving', false, true, true);
    const deleteSource = launch(
      deleteDir,
      'normal',
      true,
      0,
      undefined,
      [],
      'surviving',
      false,
      true,
    );
    const replacement = launch(
      dir,
      'normal',
      false,
      0,
      undefined,
      [],
      'whole-host',
      false,
      true,
      true,
    ).host;
    try {
      await start(original.host);
      observe(original.host, quote(2950));
      await waitSettled(original.host, 1n);
      const receipt = original.frames.find((frame) => frame.type === 'ACK')?.receipt;
      if (!receipt) throw new Error('Missing authentic retired receipt');
      const snapshotStarted = performance.now();
      const ready = await createWalSnapshot(dir, stage);
      const publishedMs = performance.now() - snapshotStarted;
      const restoreStarted = performance.now();
      await restoreWalSnapshot(ready, stage);
      console.info(
        'W05B-R2 snapshot',
        JSON.stringify({ publishedMs, restoredMs: performance.now() - restoreStarted }),
      );
      await stop(original.host);
      const insertOrphan = (path: string, body: string) => {
        const db = new DatabaseSync(path);
        try {
          db.prepare('INSERT INTO durable_receipt VALUES(1,?)').run(body);
        } finally {
          db.close();
        }
      };
      insertOrphan(join(dir, leaf), encodeReceipt(receipt));
      await expect(createWalSnapshot(dir, stage)).rejects.toThrow('DURABLE_RECEIPT_REJECTED');
      expect((await inspectReplacement(replacement)).inspection.status).toBe('UNAVAILABLE');

      const artifact = join(ready, 'snapshot.db');
      insertOrphan(artifact, encodeReceipt(receipt));
      const manifestPath = join(ready, 'complete.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { digest: string };
      manifest.digest = createHash('sha256').update(readFileSync(artifact)).digest('hex');
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const before = readdirSync(stage).sort();
      await expect(restoreWalSnapshot(ready, stage)).rejects.toThrow('DURABLE_RECEIPT_REJECTED');
      expect(readdirSync(stage).sort()).toEqual(before);

      await start(deleteSource.host);
      observe(deleteSource.host, quote(2951));
      await waitSettled(deleteSource.host, 1n);
      const deleteReceipt = deleteSource.frames.find((frame) => frame.type === 'ACK')?.receipt;
      if (!deleteReceipt) throw new Error('Missing authentic DELETE receipt');
      await stop(deleteSource.host);
      const deletePath = join(deleteDir, leaf);
      insertOrphan(deletePath, encodeReceipt(deleteReceipt));
      const originalBytes = readFileSync(deletePath);
      await expect(migrateDisposableDeleteSnapshot(deleteDir, stage)).rejects.toThrow(
        'DURABLE_RECEIPT_REJECTED',
      );
      expect(readFileSync(deletePath).equals(originalBytes)).toBe(true);
    } finally {
      if (original.host.awaitingExit) await stop(original.host);
      if (deleteSource.host.awaitingExit) await stop(deleteSource.host);
      if (replacement.awaitingExit) await stop(replacement);
      rmSync(dir, { recursive: true });
      rmSync(deleteDir, { recursive: true });
      rmSync(stage, { recursive: true });
    }
  },
  25000,
);

actual(
  'W05B-R3 certifies only snapshots compatible with the WAL recovery profile',
  async () => {
    const dir = fixture();
    const recoveryDir = fixture();
    const stage = mkdtempSync(join(realpathSync.native(tmpdir()), 'td-w05b-stage-'));
    const { host } = launch(
      dir,
      'normal',
      true,
      0,
      undefined,
      [],
      'surviving',
      false,
      true,
      true,
      '2026-12-04T14:03:00Z',
    );
    const replacement = launch(
      recoveryDir,
      'normal',
      false,
      0,
      undefined,
      [],
      'whole-host',
      false,
      true,
      true,
    ).host;
    const switchDisposableToDelete = (path: string) => {
      const db = new DatabaseSync(path);
      try {
        expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 });
        expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
        expect(db.prepare('PRAGMA journal_mode=DELETE').get()).toEqual({ journal_mode: 'delete' });
      } finally {
        db.close();
      }
    };
    try {
      await start(host);
      observe(host, quote(2960));
      await waitSettled(host, 1n);
      await stop(host);
      const source = join(dir, leaf);
      const originalBytes = readFileSync(source);
      const snapshot = await createWalSnapshot(dir, stage);
      const restored = await restoreWalSnapshot(snapshot, stage);
      expect(readFileSync(source).equals(originalBytes)).toBe(true);
      copyFileSync(restored.path, join(recoveryDir, leaf));
      expect((await inspectReplacement(replacement)).inspection).toMatchObject({
        status: 'AVAILABLE',
        generation: restored.manifest.generation,
        watermark: 1,
        unresolved: null,
      });

      const artifact = join(snapshot, 'snapshot.db');
      switchDisposableToDelete(artifact);
      const manifestPath = join(snapshot, 'complete.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { digest: string };
      const mismatchedBytes = readFileSync(artifact);
      manifest.digest = createHash('sha256').update(mismatchedBytes).digest('hex');
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const before = readdirSync(stage).sort();
      await expect(restoreWalSnapshot(snapshot, stage)).rejects.toThrow(
        'WAL_SNAPSHOT_SCHEMA_REJECTED',
      );
      expect(readFileSync(artifact).equals(mismatchedBytes)).toBe(true);
      expect(readdirSync(stage).sort()).toEqual(before);

      switchDisposableToDelete(source);
      const incompatibleSource = readFileSync(source);
      await expect(createWalSnapshot(dir, stage)).rejects.toThrow(
        'LEGACY_DATABASE_PROFILE_UNSUPPORTED',
      );
      await expect(migrateDisposableDeleteSnapshot(dir, stage)).rejects.toThrow(
        'WAL_SNAPSHOT_SCHEMA_REJECTED',
      );
      expect(readFileSync(source).equals(incompatibleSource)).toBe(true);
      // A rejected migration may leave an unpublished staging directory.
      expect(
        readdirSync(stage).filter((entry) => existsSync(join(stage, entry, 'complete.json'))),
      ).toEqual([basename(snapshot)]);
    } finally {
      if (host.awaitingExit) await stop(host);
      if (replacement.awaitingExit) await stop(replacement);
      rmSync(dir, { recursive: true });
      rmSync(recoveryDir, { recursive: true });
      rmSync(stage, { recursive: true });
    }
  },
  25000,
);

actual(
  'W05B-R1 accounts dedicated directory files before admitting normal WAL work',
  async () => {
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'td-w05b-active-'));
    const dir = mkdtempSync(join(root, 'td-w01-w03d'));
    const stage = mkdtempSync(join(realpathSync.native(tmpdir()), 'td-w05b-stage-'));
    const { host } = launch(
      dir,
      'normal',
      true,
      0,
      undefined,
      [],
      'surviving',
      false,
      true,
      true,
      undefined,
      true,
      root,
    );
    try {
      await start(host);
      observe(host, quote(2500));
      await waitSettled(host, 1n);
      const snapshot = await createWalSnapshot(dir, stage, undefined, root);
      expect((await restoreWalSnapshot(snapshot, stage)).manifest.watermark).toBe(1);
      writeFileSync(join(dir, 'synthetic-maintenance.tmp'), Buffer.alloc(4 * 1024 * 1024, 12));
      observe(host, quote(2501));
      await until(() => host.state === 'FAILED' && !host.awaitingExit);
      expect(host.failure).toBe('STORAGE_PRESSURE');
      expect(state(dir)).toMatchObject({ watermark: 1, intent: null, observations: 1 });
      conserve(host);
    } finally {
      if (host.awaitingExit) await stop(host);
      expect(realpathSync.native(root)).toBe(root);
      rmSync(root, { recursive: true });
      rmSync(stage, { recursive: true });
    }
  },
  20000,
);

actual(
  'W05B-R1 drains multiple guarded retention windows and advances historical audit',
  async () => {
    const dir = fixture();
    const { host } = launch(
      dir,
      'normal',
      true,
      0,
      undefined,
      [],
      'surviving',
      false,
      true,
      true,
      '2026-12-04T14:03:00Z',
    );
    try {
      await start(host);
      for (let i = 0; i < 36; i++) observe(host, quote(2600 + i));
      const started = performance.now();
      await waitSettled(host, 36n);
      const elapsed = performance.now() - started;
      const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
      try {
        expect(db.prepare('SELECT count(*) AS n FROM observations').get()).toEqual({ n: 0 });
        expect(
          db
            .prepare("SELECT count(*) AS n FROM guard_catalog WHERE table_name='observations'")
            .get(),
        ).toEqual({ n: 0 });
        const readAudit = db.prepare('SELECT audit FROM wal_maintenance');
        const visited = new Set<number>();
        for (let i = 0; i < 8; i++) {
          observe(host, quote(2650 + i));
          await waitSettled(host, 37n + BigInt(i));
          const cursor = readAudit.get()?.audit;
          if (typeof cursor !== 'string') throw new Error('Missing historical audit progress');
          const [relation] = JSON.parse(cursor) as [number, unknown[]];
          visited.add(relation);
        }
        expect([...visited].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
        expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      } finally {
        db.close();
      }
      console.info('W05B-R1 prune 36 rows including settlement', elapsed, 'ms');
    } finally {
      if (host.awaitingExit) await stop(host);
      rmSync(dir, { recursive: true });
    }
  },
  20000,
);

actual(
  'W05B-R1 refuses interrupted SQLite backup and migration artifacts',
  async () => {
    for (const phase of ['copy', 'migration'] as const) {
      const dir = fixture();
      const stage = mkdtempSync(join(realpathSync.native(tmpdir()), 'td-w05b-stage-'));
      const { host } = launch(
        dir,
        'normal',
        true,
        0,
        undefined,
        [],
        'surviving',
        false,
        true,
        phase === 'copy',
      );
      let copying: ChildProcessWithoutNullStreams | undefined;
      try {
        await start(host);
        observe(host, quote(2700));
        await waitSettled(host, 1n);
        const original = state(dir);
        const target = new URL(
          '../../dist/infrastructure/persistence/wal-snapshot.js',
          import.meta.url,
        ).href;
        const marker = join(dir, 'snapshot-barrier');
        const source =
          'import {writeFileSync} from "node:fs";import * as snapshot from ' +
          JSON.stringify(target) +
          ';' +
          'await snapshot[process.argv[3]](process.argv[1],process.argv[2],phase=>{if(phase!==process.argv[4])return;' +
          'writeFileSync(process.argv[5],phase);Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);});';
        const barrier = phase === 'copy' ? 'createWalSnapshot' : 'migrateDisposableDeleteSnapshot';
        copying = spawn(
          process.execPath,
          ['--input-type=module', '--eval', source, '--', dir, stage, barrier, phase, marker],
          {
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
              SystemRoot: process.env.SystemRoot,
              TEMP: tmpdir(),
              TMP: tmpdir(),
              TD_QUALIFICATION_OWNER_ADDON: process.env.TD_QUALIFICATION_OWNER_ADDON,
            },
          },
        );
        let problem = '';
        copying.stderr.on('data', (bytes: Buffer) => {
          problem += bytes.toString();
        });
        const processChild = copying;
        await until(() => existsSync(marker) || processChild.exitCode !== null);
        expect(existsSync(marker), problem).toBe(true);
        const exited = once(processChild, 'exit');
        expect(processChild.kill('SIGKILL')).toBe(true);
        await exited;
        const unfinished = readdirSync(stage).find((path) => path.startsWith('td-w05b-snapshot-'));
        if (!unfinished) throw new Error('Missing interrupted stage');
        expect(existsSync(join(stage, unfinished, 'complete.json'))).toBe(false);
        expect(existsSync(join(stage, unfinished, 'snapshot.db'))).toBe(true);
        // The crashed process is confirmed exited. Remove only its empty coordination
        // marker to independently exercise the incomplete-manifest refusal.
        rmdirSync(join(stage, '.operation'));
        await expect(restoreWalSnapshot(join(stage, unfinished), stage)).rejects.toThrow();
        expect(state(dir)).toEqual(original);
      } finally {
        if (copying?.exitCode === null && copying.signalCode === null) {
          const exited = once(copying, 'exit');
          if (copying.kill('SIGKILL')) await exited;
        }
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
        rmSync(stage, { recursive: true });
      }
    }
    const dir = fixture();
    const stage = mkdtempSync(join(realpathSync.native(tmpdir()), 'td-w05b-stage-'));
    const pending = launch(dir, 'EFFECTS', true, 0, undefined, [], 'surviving', false, true, true);
    try {
      await start(pending.host);
      observe(pending.host, quote(2701));
      await until(() => existsSync(pending.marker) || pending.host.state === 'FAILED');
      expect(existsSync(pending.marker)).toBe(true);
      const original = state(dir);
      expect(original.intent?.phase).toBe('EFFECTS');
      await expect(createWalSnapshot(dir, stage)).rejects.toThrow('WAL_SNAPSHOT_UNSETTLED');
      expect(state(dir)).toEqual(original);
    } finally {
      if (pending.host.awaitingExit) {
        const child = pending.child();
        const exited = once(child, 'exit');
        if (child.kill('SIGKILL')) await exited;
      }
      rmSync(dir, { recursive: true });
      rmSync(stage, { recursive: true });
    }
  },
  30000,
);

actual(
  'W05B verifies guarded WAL retention cutoff rollback and consistent snapshot restoration',
  async () => {
    const cutoff = '2026-12-04T14:02:00.100Z';
    const observations = [
      { ...quote(1510), receivedAt: '2026-12-04T14:02:00.0999Z' },
      { ...quote(1511), receivedAt: '2026-12-04T14:02:00.1Z' },
      { ...quote(1512), receivedAt: '2026-12-04T14:02:00.1001Z' },
    ];
    const staging = mkdtempSync(
      join(realpathSync.native(process.env.TD_W05B_STAGING_PARENT ?? tmpdir()), 'td-w05b-stage-'),
    );
    try {
      for (const interrupted of [true, false]) {
        const dir = fixture();
        const { host, child, marker } = launch(
          dir,
          interrupted ? 'IN_WAL_MAINTENANCE' : 'normal',
          true,
          0,
          undefined,
          [],
          'surviving',
          false,
          true,
          true,
          cutoff,
        );
        try {
          await start(host);
          for (const row of observations) observe(host, row);
          if (interrupted) {
            await until(() => existsSync(marker) || host.state === 'FAILED');
            expect(host.state, host.failure).toBe('READY');
            const exited = once(child(), 'exit');
            expect(child().kill('SIGKILL')).toBe(true);
            await exited;
            expect(state(dir)).toMatchObject({
              watermark: 1,
              observations: 3,
              intent: null,
              journal: 0,
            });
            continue;
          }
          await waitSettled(host, 3n);
          const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
          try {
            expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
            expect(db.prepare('SELECT received FROM observations ORDER BY id').all()).toEqual([
              { received: observations[1]?.receivedAt },
              { received: observations[2]?.receivedAt },
            ]);
            expect(
              db
                .prepare("SELECT count(*) AS n FROM guard_catalog WHERE table_name='observations'")
                .get()?.n,
            ).toBe(2);
          } finally {
            db.close();
          }
          const snapshotStarted = performance.now();
          const snapshot = await createWalSnapshot(dir, staging);
          const snapshotMs = performance.now() - snapshotStarted;
          const restoreStart = performance.now();
          const restored = await restoreWalSnapshot(snapshot, staging);
          expect(restored.manifest.watermark).toBe(1);
          const copy = new DatabaseSync(restored.path, { readOnly: true });
          try {
            expect(copy.prepare('SELECT count(*) AS n FROM observations').get()?.n).toBe(2);
          } finally {
            copy.close();
          }
          console.info(
            'W05B maintenance',
            JSON.stringify({ snapshotMs, restoreMs: performance.now() - restoreStart }),
          );
          const incomplete = mkdtempSync(join(staging, 'td-w05b-snapshot-'));
          await expect(restoreWalSnapshot(incomplete, staging)).rejects.toThrow();
        } finally {
          if (host.awaitingExit) await stop(host);
          rmSync(dir, { recursive: true });
        }
      }
    } finally {
      rmSync(staging, { recursive: true });
    }
  },
  35000,
);

actual(
  'W05B-R4 expires WAL fixtures only through explicit qualification retention clocks',
  async () => {
    const expired = { ...quote(1520), receivedAt: '2026-12-04T14:04:59.999Z' };
    const boundary = { ...quote(1521), receivedAt: '2026-12-04T14:05:00Z' };
    const newer = { ...quote(1522), receivedAt: '2026-12-04T14:05:00.001Z' };
    const later = { ...quote(1523), receivedAt: '2026-12-04T14:06:00Z' };
    const afterBoundary = retentionCutoffAt('2026-12-11T14:05:00Z');
    expect(fixtureRetentionCutoff).toBe('2026-11-29T00:00:00.000Z');
    expect(afterBoundary).toBe('2026-12-04T14:05:00.000Z');
    const inspect = (dir: string) => {
      const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
      try {
        return {
          version: db.prepare('PRAGMA user_version').get()?.user_version,
          received: db
            .prepare('SELECT received FROM observations ORDER BY id')
            .all()
            .map((row) => row.received),
          catalog: db
            .prepare("SELECT count(*) AS n FROM guard_catalog WHERE table_name='observations'")
            .get()?.n,
          maintenance: db.prepare('SELECT cutoff, audit FROM wal_maintenance').all(),
          latest: db.prepare('SELECT symbol, kind, observed FROM latest ORDER BY kind').all(),
          activeGaps: db.prepare('SELECT count(*) AS n FROM gaps WHERE resumed IS NULL').get()?.n,
          openSessions: db.prepare('SELECT count(*) AS n FROM sessions WHERE ended IS NULL').get()
            ?.n,
          integrity: db.prepare('PRAGMA integrity_check').get()?.integrity_check,
        };
      } finally {
        db.close();
      }
    };
    const results = [];
    for (const cutoff of [undefined, afterBoundary]) {
      const dir = fixture();
      const { host } = launch(
        dir,
        'normal',
        true,
        0,
        undefined,
        [],
        'surviving',
        false,
        true,
        true,
        cutoff,
      );
      try {
        await start(host);
        for (const row of [expired, boundary, newer]) observe(host, row);
        await waitSettled(host, 3n);
        observe(host, later);
        await waitSettled(host, 4n);
        await stop(host);
        expect(state(dir)).toMatchObject({ intent: null, journal: 0 });
        results.push(inspect(dir));
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
    const [fixed, advanced] = results;
    // The fixed fixture clock expires nothing, so no maintenance metadata or
    // audit transition exists, which legacy-format fixtures rely on.
    expect(fixed).toMatchObject({
      version: 8,
      received: [expired, boundary, newer, later].map((row) => row.receivedAt),
      catalog: 4,
      maintenance: [],
      activeGaps: 1,
      openSessions: 1,
      integrity: 'ok',
    });
    // A clock past the seven-day boundary prunes only the strictly older row
    // through ordinary maintenance and keeps protected and later state.
    expect(advanced).toMatchObject({
      version: 9,
      received: [boundary, newer, later].map((row) => row.receivedAt),
      catalog: 3,
      maintenance: [{ cutoff: '2026-12-04T14:05:00.!' }],
      activeGaps: 1,
      openSessions: 1,
      integrity: 'ok',
    });
    expect(advanced?.maintenance[0]?.audit).toMatch(/^\[[0-8],\[/);
    expect(advanced?.latest).toEqual(fixed?.latest);
  },
  25000,
);

actual(
  'W05B migrates only a verified settled disposable DELETE snapshot',
  async () => {
    const dir = fixture();
    const stage = mkdtempSync(
      join(realpathSync.native(process.env.TD_W05B_STAGING_PARENT ?? tmpdir()), 'td-w05b-stage-'),
    );
    const { host } = launch(dir, 'normal', true, 0, undefined, [], 'surviving', false, true);
    try {
      await start(host);
      observe(host, quote(1530));
      await waitSettled(host, 1n);
      const original = state(dir);
      const started = performance.now();
      const snapshot = await migrateDisposableDeleteSnapshot(dir, stage);
      const restored = await restoreWalSnapshot(snapshot, stage);
      expect(restored.manifest).toMatchObject({ generation: original.generation, watermark: 1 });
      const candidate = new DatabaseSync(restored.path, { readOnly: true });
      try {
        expect(candidate.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
        expect(candidate.prepare('SELECT id FROM observations').get()).toEqual({ id: 'row-1530' });
      } finally {
        candidate.close();
      }
      expect(state(dir)).toEqual(original);
      console.info(
        'W05B migrated and restored',
        performance.now() - started,
        'ms',
        statSync(restored.path).size,
        'bytes',
      );
    } finally {
      if (host.awaitingExit) await stop(host);
      rmSync(dir, { recursive: true });
      rmSync(stage, { recursive: true });
    }
  },
  20000,
);

actual(
  'W05B checkpoints the real WAL writer and fails closed under a held reader',
  async () => {
    const dir = fixture();
    const { host, data } = launch(
      dir,
      'normal',
      true,
      0,
      undefined,
      [],
      'surviving',
      false,
      true,
      true,
      undefined,
      true,
    );
    let replacement: PersistenceChildController | undefined;
    let reader: DatabaseSync | undefined;
    try {
      await start(host);
      observe(host, quote(1700));
      await waitSettled(host, 1n);
      reader = new DatabaseSync(join(dir, leaf), { readOnly: true });
      expect(reader.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
      reader.exec('BEGIN');
      expect(reader.prepare('SELECT count(*) AS n FROM observations').get()?.n).toBe(1);
      let rows = 1;
      for (let batch = 0; batch < 40 && host.state === 'READY'; batch++) {
        for (let j = 0; j < 25; j++) {
          const event = quote(1800 + batch * 25 + j);
          observe(host, { ...event, conditions: ['x'.repeat(1800)] });
        }
        rows += 25;
        await until(
          () =>
            host.state === 'FAILED' ||
            (host.observationStatus.durableAcknowledged === BigInt(rows) &&
              !host.observationStatus.pendingSettlement),
        );
      }
      expect(host.failure).toBe('STORAGE_PRESSURE');
      expect(host.observationStatus.storageWarning).toBe(true);
      await until(() => !host.awaitingExit);
      expect(reader.prepare('SELECT count(*) AS n FROM observations').get()?.n).toBe(1);
      const samples = readFileSync(data, 'utf8')
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              checkpoint?: { frames: number; checkpointed: number };
              walStorage?: { main: number; wal: number; shm: number };
            },
        );
      expect(
        samples.some((x) => x.checkpoint && x.checkpoint.frames > x.checkpoint.checkpointed),
      ).toBe(true);
      expect(samples.at(-1)?.walStorage?.wal).toBeGreaterThan(256 * 1024);
      reader.exec('COMMIT');
      reader.close();
      reader = undefined;
      const durable = state(dir);
      expect(durable.intent).toBeNull();
      expect(durable.watermark).toBeGreaterThan(1);
      expect(durable.observations).toBe(Number(host.observationStatus.durableAcknowledged));
      conserve(host);
      const last = durable.last;
      if (!last) throw new Error('Missing pressure settlement');
      replacement = launch(
        dir,
        'normal',
        false,
        0,
        undefined,
        [],
        'whole-host',
        false,
        true,
        true,
        undefined,
        true,
      ).host;
      const report = await inspectReplacement(replacement);
      expect(report.inspection).toMatchObject({
        status: 'AVAILABLE',
        watermark: last.sequence,
        unresolved: null,
      });
      const confirmation = await recoveryReply(replacement, {
        kind: 'RECONCILE',
        authorization: randomUUID(),
        generation: last.generation,
        sequence: last.sequence,
        digest: last.digest,
        count: last.count,
        bytes: last.bytes,
        binding: last.binding,
        receipt: last.receipt,
        seal: last.seal,
      });
      const epoch = replacement.hostRecoveryAccounting?.epoch.id;
      if (!epoch) throw new Error('Missing replacement epoch');
      expect(replacement.reconcileHostAccounting(epoch, confirmation)).toBe('RECONCILED');
      const session = randomUUID();
      expect(
        replacement.requestRebaseline({
          operation: randomUUID(),
          authorization: randomUUID(),
          generation: last.generation,
          watermark: last.sequence,
          terminal: last.seal,
          prior: 'fixture',
          session,
          at: '2026-12-04T14:10:00Z',
          symbols: ['SPY'],
        }),
      ).toBe(true);
      const writing = replacement;
      await until(
        () => writing.rebaselineConfirmation?.result === 'COMPLETE' || writing.state === 'FAILED',
      );
      expect(writing.state, writing.failure).toBe('READY');
      observe(writing, {
        ...quote(1799),
        sessionId: session,
        observedAt: '2026-12-04T14:12:00Z',
        receivedAt: '2026-12-04T14:12:01Z',
      });
      await waitSettled(writing, 1n);
      expect(state(dir)).toMatchObject({
        generation: last.generation,
        watermark: last.sequence + 1,
      });
      console.info(
        'W05B pressure',
        JSON.stringify({ watermark: durable.watermark, lastSample: samples.at(-1) }),
      );
    } finally {
      reader?.close();
      if (replacement?.awaitingExit) await stop(replacement);
      if (host.awaitingExit) await stop(host);
      rmSync(dir, { recursive: true });
    }
  },
  45000,
);

actual(
  'W05B refuses a missing disposable WAL location',
  async () => {
    const dir = fixture();
    const { host } = launch(dir, 'normal', false, 0, undefined, [], 'surviving', false, true, true);
    rmSync(dir, { recursive: true });
    expect(host.start()).toBe(true);
    await until(() => host.state === 'FAILED' && !host.awaitingExit);
    expect(host.failure).toBe('PATH_REJECTED');
    expect(existsSync(dir)).toBe(false);
  },
  10000,
);

function exerciseContinuousQualification(wal: boolean) {
  return async () => {
    const dir = fixture();
    const { host, data } = launch(
      dir,
      'normal',
      true,
      0,
      undefined,
      [],
      'surviving',
      false,
      true,
      wal,
    );
    const baseTrade = compactGapBatch(2, true).entries[1]?.item;
    if (baseTrade?.kind !== 'trade') throw new Error('Missing synthetic trade');
    const prices = ['12', '10', '13'];
    const samples: number[] = [];
    try {
      await start(host);
      let generation: unknown;
      for (const [i, price] of prices.entries()) {
        const minute = String(i + 3).padStart(2, '0');
        const event = {
          ...baseTrade,
          id: 'normal-' + String(i),
          identity: 'normal-' + String(i),
          price,
          observedAt: '2026-12-04T14:' + minute + ':00Z',
          receivedAt: '2026-12-04T14:' + minute + ':01Z',
        };
        const began = performance.now();
        observe(host, event);
        observe(host, {
          ...event,
          id: event.id + '-duplicate',
          receivedAt: '2026-12-04T14:' + minute + ':02Z',
        });
        await waitSettled(host, BigInt(2 * (i + 1)));
        samples.push(performance.now() - began);
        const durable = state(dir);
        generation ??= durable.generation;
        expect(durable).toMatchObject({
          generation,
          watermark: i + 1,
          observations: i + 1,
          intent: null,
          journal: 0,
          chunks: 0,
          receipt: undefined,
        });
        expect(host.observationStatus).toMatchObject({
          admitted: BigInt(2 * (i + 1)),
          durableInserted: BigInt(i + 1),
          durableDuplicates: BigInt(i + 1),
          durableKnownLoss: 0n,
        });
        conserve(host);
        const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
        try {
          expect(
            db.prepare('SELECT payload,received FROM observations WHERE id=?').get(event.id),
          ).toEqual({ payload: encodeObservation(event), received: event.receivedAt });
          expect(
            db
              .prepare("SELECT observed,uncertain FROM latest WHERE symbol='S0' AND kind='trade'")
              .get(),
          ).toEqual({ observed: event.observedAt, uncertain: 0 });
        } finally {
          db.close();
        }
      }
      const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
      try {
        expect(
          db.prepare('SELECT trigger_id,direction FROM conditions ORDER BY detected').all(),
        ).toEqual([
          { trigger_id: 'normal-1', direction: 'below' },
          { trigger_id: 'normal-2', direction: 'above' },
        ]);
        expect(
          db
            .prepare(
              "SELECT count(*) AS n FROM observations o JOIN guard_catalog c ON c.table_name='observations' AND c.row_key=json_array(o.id)",
            )
            .get(),
        ).toEqual({ n: 3 });
        expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      } finally {
        db.close();
      }
      console.info(
        'W04D normal',
        JSON.stringify({
          samples,
          queueHighWater: host.observationStatus.queueHighWater,
          batches: readFileSync(data, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as unknown),
        }),
      );
    } finally {
      if (host.awaitingExit) await stop(host);
      rmSync(dir, { recursive: true });
    }
  };
}
actual(
  'W04D verifies continuous mixed batches and durable attribution',
  exerciseContinuousQualification(false),
  20000,
);
actual(
  'W05B runs compiled WAL FULL observations with durable attribution',
  exerciseContinuousQualification(true),
  20000,
);

function exerciseRecoveryQualification(wal: boolean) {
  return async () => {
    for (const cut of ['EFFECTS', 'RESERVED', 'IN_EFFECTS'] as const) {
      const dir = fixture();
      const { seed, inputs } = combinedWorkload('wide-closures');
      const originals = cut === 'EFFECTS' ? exactWideBatch(inputs) : inputs.slice(0, 2);
      const { host, child, marker, data } = launch(
        dir,
        cut,
        true,
        0,
        undefined,
        seed,
        'surviving',
        false,
        true,
        wal,
      );
      const terminate = async () => {
        const exited = once(child(), 'exit');
        expect(child().kill('SIGKILL')).toBe(true);
        await exited;
      };
      const checkConservation = () => {
        const s = host.observationStatus;
        expect(s.admitted).toBe(
          BigInt(s.queued + s.forming + s.inFlight + s.childReceived) +
            s.uncertain +
            s.abandoned +
            s.rejectedDispatch +
            s.syntheticCompleted +
            s.durableAcknowledged +
            s.durableKnownLoss,
        );
      };
      try {
        await start(host);
        for (const item of originals) observe(host, item);
        await until(() => existsSync(marker) || host.state === 'FAILED');
        expect(host.state, host.failure).toBe('READY');
        checkConservation();
        await terminate();
        checkConservation();
        const original = state(dir);
        const intent = original.intent;
        if (!intent) throw new Error('Missing original reservation');
        const replacementStarted = performance.now();
        const report = await inspectReplacement(host);
        const replacementMs = performance.now() - replacementStarted;
        const outcome =
          cut === 'EFFECTS' ? 'COMMITTED' : cut === 'RESERVED' ? 'NOT_COMMITTED' : 'AMBIGUOUS';
        expect(report.inspection).toMatchObject({
          status: 'AVAILABLE',
          generation: intent.generation,
          watermark: 0,
          unresolved: { outcome },
        });
        if (cut === 'IN_EFFECTS') {
          expect(host.observationStatus.uncertain).toBe(2n);
          await stop(host);
          expect(state(dir)).toEqual(original);
          console.info(
            'W04D contained',
            JSON.stringify({ replacementMs, uncertain: 2, watermark: 0, phase: intent.phase }),
          );
          continue;
        }
        const action: RecoveryAction =
          cut === 'EFFECTS'
            ? committedAction(dir)
            : {
                kind: 'SETTLE_KNOWN_LOSS',
                authorization: randomUUID(),
                generation: intent.generation,
                sequence: intent.sequence,
                digest: intent.digest,
                count: intent.count,
                bytes: intent.bytes,
                binding: intent.binding,
                batch: intent.batch,
                watermark: 0,
                groupSeal: createHash('sha256').update(intent.lossGroups).digest('hex'),
                at: '2026-12-04T14:10:00Z',
              };
        const recoveryStarted = performance.now();
        const reply = await recoveryReply(host, action);
        const recoveryMs = performance.now() - recoveryStarted;
        expect(reply.result).toBe(cut === 'EFFECTS' ? 'COMMITTED_RECOVERY' : 'KNOWN_LOSS_RECOVERY');
        const terminal = readRetainedSettlement(reply.terminal, true);
        const epoch = host.hostRecoveryAccounting?.epoch.id;
        if (!epoch) throw new Error('Missing accounting epoch');
        const accountingStarted = performance.now();
        expect(host.reconcileHostAccounting(epoch, reply)).toBe('RECONCILED');
        const accountingMs = performance.now() - accountingStarted;
        expect(host.reconcileHostAccounting(epoch, reply)).toBe('ALREADY_RECONCILED');
        checkConservation();
        const committed = cut === 'EFFECTS';
        expect(host.observationStatus).toMatchObject({
          durableAcknowledged: committed ? 100n : 0n,
          durableInserted: committed ? 60n : 0n,
          durableDuplicates: committed ? 40n : 0n,
          durableKnownLoss: committed ? 0n : 2n,
          uncertain: 0n,
        });
        expect(host.hostRecoveryAccounting.externalLoss).toBe('UNKNOWN');
        const session = randomUUID();
        const cmd = {
          operation: randomUUID(),
          authorization: randomUUID(),
          generation: intent.generation,
          watermark: 1,
          terminal: terminal.seal,
          prior: 'fixture',
          session,
          at: '2026-12-04T14:10:00Z',
          symbols: [...new Set(originals.map((item) => item.symbol))].sort(),
        };
        const rebaselineStarted = performance.now();
        expect(host.requestRebaseline(cmd)).toBe(true);
        await until(
          () => host.rebaselineConfirmation?.result === 'COMPLETE' || host.state === 'FAILED',
        );
        expect(host.state, host.failure).toBe('READY');
        const rebaselineMs = performance.now() - rebaselineStarted;
        const beforeFresh = new DatabaseSync(join(dir, leaf), { readOnly: true });
        try {
          expect(
            beforeFresh.prepare('SELECT count(*) AS n FROM latest WHERE uncertain=0').get(),
          ).toEqual({ n: 0 });
          expect(
            beforeFresh.prepare('SELECT count(*) AS n FROM condition_state WHERE armed=1').get(),
          ).toEqual({ n: 0 });
          const losses = beforeFresh
            .prepare(
              'SELECT session_id,symbol,kind,count,first_observed,last_received FROM observation_losses ORDER BY kind',
            )
            .all();
          expect(losses).toEqual(
            committed
              ? []
              : [...originals]
                  .sort((a, b) => a.kind.localeCompare(b.kind))
                  .map((item) => ({
                    session_id: item.sessionId,
                    symbol: item.symbol,
                    kind: item.kind,
                    count: 1,
                    first_observed: item.observedAt,
                    last_received: item.receivedAt,
                  })),
          );
        } finally {
          beforeFresh.close();
        }
        const trade = inputs.find((item) => item.kind === 'trade');
        if (trade?.kind !== 'trade') throw new Error('Missing integrated trade');
        const rows = [
          {
            ...trade,
            id: 'd-historical',
            identity: 'd-historical',
            sessionId: session,
            observedAt: '2026-12-04T14:11:00Z',
            receivedAt: '2026-12-04T14:12:01Z',
          },
          {
            ...trade,
            id: 'd-fresh',
            identity: 'd-fresh',
            sessionId: session,
            observedAt: '2026-12-04T14:12:00Z',
            receivedAt: '2026-12-04T14:12:01Z',
            price: '12',
          },
          {
            ...trade,
            id: 'd-cross',
            identity: 'd-cross',
            sessionId: session,
            observedAt: '2026-12-04T14:13:00Z',
            receivedAt: '2026-12-04T14:13:01Z',
            price: '10',
          },
        ];
        const timings: number[] = [];
        for (const [i, row] of rows.entries()) {
          const started = performance.now();
          observe(host, row);
          await waitSettled(host, (committed ? 100n : 0n) + BigInt(i + 1));
          timings.push(performance.now() - started);
          checkConservation();
        }
        expect(state(dir)).toMatchObject({
          generation: intent.generation,
          watermark: 4,
          intent: null,
          receipt: undefined,
          chunks: 0,
          journal: 0,
          observations: committed ? 63 : 3,
          losses: committed ? 0 : 2,
        });
        const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
        try {
          expect(
            db
              .prepare("SELECT eligibility FROM observations WHERE id LIKE 'd-%' ORDER BY observed")
              .all(),
          ).toEqual([
            { eligibility: 'HISTORY_ONLY' },
            { eligibility: 'STATE_ELIGIBLE' },
            { eligibility: 'STATE_ELIGIBLE' },
          ]);
          expect(db.prepare('SELECT trigger_id,direction FROM conditions').all()).toEqual([
            { trigger_id: 'd-cross', direction: 'below' },
          ]);
          expect(
            db
              .prepare(
                "SELECT recovery_boundary FROM gaps WHERE symbol='S0' AND kind='trade' AND recovered_session=?",
              )
              .get(session),
          ).toEqual({ recovery_boundary: '2026-12-04T14:11:00.000000000Z' });
          expect(db.prepare('SELECT id FROM sessions WHERE ended IS NULL').get()).toEqual({
            id: session,
          });
          expect(
            db
              .prepare("SELECT json_type(body,'$.activation') AS type FROM rebaseline_checkpoint")
              .get(),
          ).toEqual({ type: 'text' });
          expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
          if (committed) {
            const retained = originals[0];
            if (!retained) throw new Error('Missing original observation');
            expect(
              db.prepare('SELECT payload,received FROM observations WHERE id=?').get(retained.id),
            ).toEqual({ payload: encodeObservation(retained), received: retained.receivedAt });
          }
          console.info(
            'W04D',
            cut,
            JSON.stringify({
              replacementMs,
              inspectionUs: report.metrics.inspectUs,
              recoveryMs,
              accountingMs,
              rebaselineMs,
              timings,
              queueHighWater: host.observationStatus.queueHighWater,
              checkpoint: db
                .prepare('SELECT length(CAST(body AS BLOB)) AS bytes FROM rebaseline_checkpoint')
                .get(),
              samples: readFileSync(data, 'utf8')
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line) as unknown),
            }),
          );
        } finally {
          db.close();
        }
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
  };
}
actual(
  'W04D joins committed and known-loss recovery to resumed settlement and contains ambiguity',
  exerciseRecoveryQualification(false),
  55000,
);
actual(
  'W05B preserves committed known-loss and ambiguous outcomes under WAL FULL',
  exerciseRecoveryQualification(true),
  55000,
);

actual(
  'W04C-R4 settles all three combined workloads with compact provenance and bounded images',
  async () => {
    for (const sample of ['wide-closures', 'mixed', 'duplicates'] as const) {
      const dir = fixture();
      const { seed, history, inputs, duplicates } = combinedWorkload(sample);
      const { host, data } = launch(
        dir,
        'normal',
        true,
        0,
        undefined,
        [...seed, ...history],
        undefined,
        false,
        true,
      );
      try {
        await start(host);
        for (const item of inputs) observe(host, item);
        await waitSettled(host, BigInt(inputs.length));
        const expectedInserted = sample === 'duplicates' ? 0 : 60;
        expect(host.observationStatus).toMatchObject({
          durableAcknowledged: BigInt(inputs.length),
          durableInserted: BigInt(expectedInserted),
          durableDuplicates: BigInt(duplicates.length),
        });
        expect(state(dir)).toMatchObject({
          watermark: 1,
          intent: null,
          observations: duplicates.length + expectedInserted,
        });
        const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
        try {
          expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(8);
          expect(
            db.prepare('SELECT count(*) AS n FROM gaps WHERE resumed IS NOT NULL').get()?.n,
          ).toBe(sample === 'wide-closures' ? 60 : 0);
          const payload = db.prepare('SELECT payload,received FROM observations WHERE id=?');
          for (const { item, image } of duplicates)
            expect(payload.get(item.id)).toEqual({ payload: image[6], received: item.receivedAt });
        } finally {
          db.close();
        }
        console.info('W04C-R4 combined', sample, readFileSync(data, 'utf8').trim());
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
    const maxDir = fixture();
    const { seed, inputs } = combinedWorkload('wide-closures');
    const maxBatch = exactWideBatch(inputs);
    const maximum = launch(maxDir, 'normal', true, 0, undefined, seed, undefined, false, true);
    try {
      await start(maximum.host);
      for (const item of maxBatch) observe(maximum.host, item);
      await waitSettled(maximum.host, 100n);
      expect(maximum.host.observationStatus).toMatchObject({
        durableAcknowledged: 100n,
        durableInserted: 60n,
        durableDuplicates: 40n,
      });
      expect(state(maxDir)).toMatchObject({ watermark: 1, intent: null, observations: 60 });
      const db = new DatabaseSync(join(maxDir, leaf), { readOnly: true });
      try {
        expect(
          db.prepare('SELECT count(*) AS n FROM gaps WHERE resumed IS NOT NULL').get()?.n,
        ).toBe(60);
      } finally {
        db.close();
      }
      console.info(
        'W04C-R4 exact input and wide closures',
        readFileSync(maximum.data, 'utf8').trim(),
      );
    } finally {
      if (maximum.host.awaitingExit) await stop(maximum.host);
      rmSync(maxDir, { recursive: true });
    }
    for (const { sample, phase } of [
      { sample: 'mixed', phase: 'RESERVED' },
      { sample: 'wide-closures', phase: 'IN_EFFECTS' },
      { sample: 'wide-closures', phase: 'EFFECTS' },
    ] as const) {
      const dir = fixture();
      const { seed, history, inputs } = combinedWorkload(sample);
      const { host, child, marker } = launch(
        dir,
        phase,
        true,
        0,
        undefined,
        [...seed, ...history],
        undefined,
        false,
        true,
      );
      try {
        await start(host);
        for (const item of inputs) observe(host, item);
        await until(() => existsSync(marker) || host.state === 'FAILED');
        expect(host.state, phase + ' ' + (host.failure ?? '')).toBe('READY');
        const exited = once(child(), 'exit');
        expect(child().kill('SIGKILL')).toBe(true);
        await exited;
        const snapshot = state(dir);
        const intent = snapshot.intent;
        if (!intent) throw new Error('Missing original combined reservation');
        expect(JSON.parse(intent.plan)).toMatchObject({ version: 5 });
        expect(snapshot.observations).toBe(
          phase === 'RESERVED' ? 40 : phase === 'EFFECTS' ? 60 : 0,
        );
        const replacement = await inspectReplacement(host);
        expect(replacement.inspection).toMatchObject({ watermark: 0, status: 'AVAILABLE' });
        if (phase === 'IN_EFFECTS') {
          expect(replacement.inspection).toMatchObject({ unresolved: { outcome: 'AMBIGUOUS' } });
          expect(state(dir).intent).toEqual(intent);
          continue;
        }
        const action: RecoveryAction =
          phase === 'EFFECTS'
            ? committedAction(dir)
            : {
                kind: 'SETTLE_KNOWN_LOSS',
                generation: intent.generation,
                sequence: intent.sequence,
                batch: intent.batch,
                binding: intent.binding,
                digest: intent.digest,
                count: intent.count,
                bytes: intent.bytes,
                watermark: 0,
                authorization: randomUUID(),
                groupSeal: createHash('sha256').update(intent.lossGroups).digest('hex'),
                at: '2026-12-04T14:10:00Z',
              };
        const settled = await recoveryReply(host, action);
        expect(settled.result).toBe(
          phase === 'EFFECTS' ? 'COMMITTED_RECOVERY' : 'KNOWN_LOSS_RECOVERY',
        );
        expect((await recoveryReply(host, action)).result).toBe('PREVIOUSLY_SETTLED');
        await stop(host);
        expect((await inspectReplacement(host)).inspection).toMatchObject({
          watermark: 1,
          unresolved: null,
          status: 'AVAILABLE',
        });
        const db = new DatabaseSync(join(dir, leaf), { readOnly: true });
        try {
          expect(db.prepare('SELECT count(*) AS n FROM observations').get()?.n).toBe(
            snapshot.observations,
          );
        } finally {
          db.close();
        }
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
  },
  55_000,
);

function exerciseCheckpointQualification(wal: boolean) {
  return async () => {
    const historyCases = [
      { history: 0, cut: 'IN_REBASELINE_CHECKPOINT', cursor: null },
      { history: 0, cut: 'REBASELINE_CHECKPOINT', cursor: 0 },
      { history: 1000, cut: 'IN_REBASELINE_CHUNK', cursor: 0 },
      { history: 0, cut: 'REBASELINE_CHUNK', cursor: 1 },
      { history: 0, cut: 'IN_REBASELINE_NEXT_CHUNK', cursor: 1 },
      { history: 0, cut: 'IN_REBASELINE_COMPLETION', cursor: 30 },
      { history: 10000, cut: 'REBASELINE_COMPLETE', cursor: 30 },
    ] as const;
    for (const { history, cut, cursor } of historyCases) {
      const dir = fixture();
      const { entries, seed } = compactGapBatch(60, false);
      const symbols = [...new Set(entries.map(({ item }) => item.symbol))].sort();
      const stateSeed: Effect[] = [
        ...seed.map((effect): Effect => {
          if (!effect.after) throw new Error('Missing qualification gap');
          const after = [...effect.after];
          after[5] = String(after[5]) + '"'.repeat(4);
          after[6] = 'disconnected';
          return { ...effect, after };
        }),
        ...entries.map(({ item }): Effect => ({
          table: 'latest',
          operation: 'INSERT',
          input: null,
          before: null,
          after: [item.symbol, item.kind, item.observedAt, encodeObservation(item), 0],
        })),
        ...symbols.map((symbol): Effect => ({
          table: 'condition_state',
          operation: 'INSERT',
          input: null,
          before: null,
          after: [symbol, '11', 1, 1],
        })),
      ];
      const { host, child, marker, data } = launch(
        dir,
        'SETTLED',
        true,
        history,
        cut,
        stateSeed,
        'surviving',
        false,
        true,
        wal,
      );
      try {
        await start(host);
        observe(host, quote(1201));
        await until(() => existsSync(marker) || host.state === 'FAILED');
        expect(host.state, host.failure).toBe('READY');
        let exited = once(child(), 'exit');
        expect(child().kill('SIGKILL')).toBe(true);
        await exited;
        rmSync(marker);
        const last = state(dir).last;
        if (!last) throw new Error('Missing initial settlement');
        await inspectReplacement(host);
        const reconcileStarted = performance.now();
        const confirmation = await recoveryReply(host, {
          kind: 'RECONCILE',
          authorization: randomUUID(),
          generation: last.generation,
          sequence: last.sequence,
          binding: last.binding,
          bytes: last.bytes,
          count: last.count,
          digest: last.digest,
          receipt: last.receipt,
          seal: last.seal,
        });
        const terminalReconciliationMs = performance.now() - reconcileStarted;
        const epoch = host.hostRecoveryAccounting?.epoch.id;
        if (!epoch) throw new Error('Missing accounting epoch');
        const session = randomUUID();
        const command = {
          operation: randomUUID(),
          authorization: randomUUID(),
          generation: last.generation,
          watermark: 1,
          terminal: last.seal,
          prior: 'fixture',
          session,
          at: '2026-12-04T14:10:00.0000000001Z',
          symbols,
        };
        expect(host.requestRebaseline(command)).toBe(false);
        const accountingStarted = performance.now();
        expect(host.reconcileHostAccounting(epoch, confirmation)).toBe('RECONCILED');
        const accountingMs = performance.now() - accountingStarted;
        expect(host.requestRebaseline(command)).toBe(true);
        expect(host.admitObservation(quote(1202))).toBe('UNAVAILABLE');
        await until(() => existsSync(marker) || host.state === 'FAILED');
        expect(host.state, host.failure).toBe('READY');
        exited = once(child(), 'exit');
        expect(child().kill('SIGKILL')).toBe(true);
        await exited;
        rmSync(marker);
        const restartStarted = performance.now();
        const report = await inspectReplacement(host);
        const replacementReadyMs = performance.now() - restartStarted;
        if (cursor === null) expect(report.checkpoint).toBeUndefined();
        else
          expect(report.checkpoint).toMatchObject({
            operation: command.operation,
            session,
            cursor,
            complete: cut === 'REBASELINE_COMPLETE',
          });
        const checkpointDb = new DatabaseSync(join(dir, leaf), { readOnly: true });
        try {
          expect(
            checkpointDb
              .prepare("SELECT count(*) AS n FROM gaps WHERE latest_reason='process_interruption'")
              .get()?.n,
          ).toBe(2 * (cursor ?? 0));
        } finally {
          checkpointDb.close();
        }
        const resumeStarted = performance.now();
        expect(host.requestRebaseline({ ...command, authorization: randomUUID() })).toBe(true);
        await until(() => host.rebaselineConfirmation !== undefined || host.state === 'FAILED');
        expect(host.state, host.failure).toBe('READY');
        expect(host.rebaselineConfirmation?.result).toBe('COMPLETE');
        const resumeMs = performance.now() - resumeStarted;
        const rebaselineSample = readFileSync(data, 'utf8')
          .trim()
          .split('\n')
          .filter((line) => line.includes('"stage":"rebaseline"'))
          .at(-1);
        expect(rebaselineSample).toBeDefined();
        const reader = new DatabaseSync(join(dir, leaf), { readOnly: true });
        try {
          expect(reader.prepare('SELECT id,ready FROM sessions WHERE ended IS NULL').get()).toEqual(
            { id: session, ready: command.at },
          );
          expect(
            reader
              .prepare(
                "SELECT count(*) AS n FROM gaps WHERE latest_reason='process_interruption' AND resumed IS NULL",
              )
              .get()?.n,
          ).toBe(60);
          expect(
            reader.prepare('SELECT count(*) AS n FROM latest WHERE uncertain=1').get()?.n,
          ).toBe(60);
          expect(
            reader.prepare('SELECT count(*) AS n FROM condition_state WHERE armed=0').get()?.n,
          ).toBe(30);
          const checkpointBytes = reader
            .prepare('SELECT length(CAST(body AS BLOB)) AS bytes FROM rebaseline_checkpoint')
            .get()?.bytes;
          expect(checkpointBytes).toBeLessThanOrEqual(1024);
          const trade = entries.find(
            ({ item }) => item.symbol === 'S0' && item.kind === 'trade',
          )?.item;
          if (trade?.kind !== 'trade') throw new Error('Missing qualification trade');
          const historical = {
            ...trade,
            sessionId: session,
            observedAt: '2026-12-04T14:11:00.00000000001Z',
            receivedAt: '2026-12-04T14:11:01Z',
          };
          const fresh = {
            ...trade,
            sessionId: session,
            id: 'w04c-first',
            identity: 'w04c-first',
            tradeId: 'w04c-first',
            observedAt: '2026-12-04T14:11:00.0000000002Z',
            receivedAt: '2026-12-04T14:11:01Z',
          };
          const crossing = {
            ...fresh,
            id: 'w04c-crossing',
            identity: 'w04c-crossing',
            tradeId: 'w04c-crossing',
            price: '10',
            observedAt: '2026-12-04T14:12:00Z',
            receivedAt: '2026-12-04T14:12:01Z',
          };
          const ingestion = performance.now();
          observe(host, historical);
          await waitSettled(host, 2n);
          const firstSettlementMs = performance.now() - ingestion;
          expect(
            reader.prepare('SELECT eligibility FROM observations WHERE id=?').get(historical.id)
              ?.eligibility,
          ).toBe('HISTORY_ONLY');
          expect(
            reader.prepare("SELECT uncertain FROM latest WHERE symbol='S0' AND kind='trade'").get()
              ?.uncertain,
          ).toBe(1);
          expect(
            reader.prepare("SELECT armed FROM condition_state WHERE symbol='S0'").get()?.armed,
          ).toBe(0);
          const freshStarted = performance.now();
          observe(host, fresh);
          await waitSettled(host, 3n);
          const freshEligibilityMs = performance.now() - freshStarted;
          expect(reader.prepare('SELECT count(*) AS n FROM conditions').get()?.n).toBe(0);
          expect(
            reader.prepare('SELECT eligibility FROM observations WHERE id=?').get(fresh.id)
              ?.eligibility,
          ).toBe('STATE_ELIGIBLE');
          expect(
            reader.prepare("SELECT resumed FROM gaps WHERE symbol='S0' AND kind='trade'").get()
              ?.resumed,
          ).toBe('2026-12-04T14:11:01.000000000Z');
          observe(host, crossing);
          await waitSettled(host, 4n);
          expect(reader.prepare('SELECT trigger_id,direction FROM conditions').get()).toEqual({
            trigger_id: 'w04c-crossing',
            direction: 'below',
          });
          expect(
            reader.prepare('SELECT generation,watermark FROM durable_generation').get(),
          ).toEqual({ generation: last.generation, watermark: 4 });
          console.info(
            'W04C-R4 resumed',
            JSON.stringify({
              history,
              cut,
              replacementReadyMs,
              terminalReconciliationMs,
              accountingMs,
              resumeMs,
              firstSettlementMs,
              freshEligibilityMs,
              checkpointBytes,
              rebaselineSample,
              threeSettlementsMs: performance.now() - ingestion,
            }),
          );
        } finally {
          reader.close();
        }
        if (history === 10000) {
          const terminated = once(child(), 'exit');
          expect(child().kill('SIGKILL')).toBe(true);
          await terminated;
          const replacement = await inspectReplacement(host);
          expect(replacement.inspection).toMatchObject({
            status: 'AVAILABLE',
            generation: last.generation,
            watermark: 4,
            unresolved: null,
          });
          expect(host.requestRebaseline(command)).toBe(false);
        }
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(dir, { recursive: true });
      }
    }
  };
}
actual(
  'W04C-R4 checkpoints rebaseline and resumes an actual replacement writer',
  exerciseCheckpointQualification(false),
  90000,
);
actual(
  'W05B resumes the full checkpointed monitoring scope under WAL FULL',
  exerciseCheckpointQualification(true),
  90000,
);

function exerciseWholeHostQualification(wal: boolean) {
  return async () => {
    const cases = [
      { cut: 'BEFORE_RESERVATION', original: 'BEFORE_RESERVATION', watermark: 0, outcome: null },
      { cut: 'RESERVED', original: 'RESERVED', watermark: 0, outcome: 'NOT_COMMITTED' },
      { cut: 'EXECUTING', original: 'EXECUTING', watermark: 0, outcome: 'AMBIGUOUS' },
      { cut: 'EFFECTS', original: 'EFFECTS', watermark: 0, outcome: 'COMMITTED' },
      { cut: 'SETTLED', original: 'SETTLED', watermark: 1, outcome: null },
      { cut: 'COMMITTED_RECOVERY', original: 'EFFECTS', watermark: 1, outcome: null },
      { cut: 'KNOWN_LOSS_COMMITTED', original: 'RESERVED', watermark: 1, outcome: null },
      { cut: 'BEFORE_ACCOUNTING', original: 'EFFECTS', watermark: 1, outcome: null },
      { cut: 'REBASELINE_CHECKPOINT', original: 'EFFECTS', watermark: 1, outcome: null },
      { cut: 'REBASELINE_CHUNK', original: 'EFFECTS', watermark: 1, outcome: null },
      { cut: 'REBASELINE_COMPLETE', original: 'EFFECTS', watermark: 1, outcome: null },
      { cut: 'RESUMED_SETTLED', original: 'EFFECTS', watermark: 2, outcome: null },
    ] as const;
    const addon = process.env.TD_QUALIFICATION_OWNER_ADDON;
    if (!addon) throw new Error('Missing qualification addon');
    const sourceUrl = (module: string) =>
      JSON.stringify(
        new URL('../../dist/infrastructure/persistence/' + module + '.js', import.meta.url).href,
      );
    for (const sample of cases) {
      const dir = fixture();
      const marker = join(dir, 'whole-final');
      const first = join(dir, 'whole-initial');
      const identity = join(dir, 'whole-identity');
      const childSource = `
import { runPersistenceChild } from ${sourceUrl('child-entry')};
import { writeFileSync,renameSync } from 'node:fs';
const original=!['recovery','wal-recovery'].includes(process.argv.at(-1));
const path=original?${JSON.stringify(sample.cut === sample.original ? marker : first)}:${JSON.stringify(marker)};
const stopAt=original?${JSON.stringify(sample.original)}:${JSON.stringify(sample.cut)};
await runPersistenceChild(process.argv.slice(1),undefined,{
 walMaintenanceCutoff:${JSON.stringify(fixtureRetentionCutoff)},
 durableBootstrap(apply){apply([{table:'sessions',operation:'INSERT',before:null,after:['fixture','2026-12-04T14:00:00Z','2026-12-04T14:00:00Z',null,null],input:null}]);},
 durableBarrier(phase){
   if(phase!==stopAt)return;
   writeFileSync(path+'.tmp',phase);renameSync(path+'.tmp',path);
   Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);
 }
});
`;
      const hostSource = `
import { PersistenceChildController } from ${sourceUrl('child-controller')};
import { inspectDurable } from ${sourceUrl('durable-intent')};
import { readReceipt,receiptIdentity,readLast } from ${sourceUrl('durable-receipt')};
import { readRetainedSettlement } from ${sourceUrl('recovery-action')};
import { randomUUID,createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync,writeFileSync,renameSync } from 'node:fs';
const directory=${JSON.stringify(dir)}, file=${JSON.stringify(join(dir, leaf))};
const cut=${JSON.stringify(sample.cut)}, original=${JSON.stringify(sample.original)};
const marker=${JSON.stringify(marker)}, first=${JSON.stringify(first)}, identity=${JSON.stringify(identity)};
const source=${JSON.stringify(childSource)};
let child,host;
const publish=(path,body)=>{writeFileSync(path+'.tmp',body);renameSync(path+'.tmp',path);};
host=new PersistenceChildController(
 {directory,executable:process.execPath,addon:${JSON.stringify(addon)},settlementQualification:true,
  combinedEvidenceQualification:true,walQualification:${String(wal)},accountingRecoveryQualification:'surviving'},
 undefined,
 {launch(spec){
    child=spawn(spec.executable,['--input-type=module','--eval',source,'--',...spec.args],
      {cwd:spec.cwd,env:spec.env,windowsHide:true,stdio:['pipe','pipe','pipe']});
    publish(identity,JSON.stringify({pid:child.pid,epoch:host.hostRecoveryAccounting.epoch.id}));
    return child;
  },
  schedule(callback,ms){const timer=setTimeout(callback,ms);return ()=>clearTimeout(timer);}},
);
const until=async(test)=>{
 const start=performance.now();
 while(!test()){
  if(host.state==='FAILED')throw new Error(host.failure);
  if(performance.now()-start>18000)throw new Error('TIMEOUT');
  await new Promise(resolve=>setImmediate(resolve));
 }
};
const pause=()=>{publish(marker,cut);Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);};
if(!host.start())throw new Error('Failed original host launch');
await until(()=>host.state==='READY');
if(host.admitObservation(${JSON.stringify(quote(1301))})!=='ACCEPTED')throw new Error('Failed original admission');
if(cut===original){await until(()=>existsSync(marker));await new Promise(resolve=>setTimeout(resolve,30000));}
else {
 await until(()=>existsSync(first));
 const ended=once(child,'exit'); child.kill('SIGKILL'); await ended;
 const db=new DatabaseSync(file,{readOnly:true});
 let action;
 try {
   const {intent,watermark}=inspectDurable(db.prepare.bind(db),true,5);
   if(!intent)throw new Error('Missing original intent');
   const base={ generation:intent.generation,sequence:intent.sequence,binding:intent.binding,batch:intent.batch,
     digest:intent.digest,count:intent.count,bytes:intent.bytes,authorization:randomUUID(),watermark };
   action=original==='RESERVED'?
     {...base,kind:'SETTLE_KNOWN_LOSS',groupSeal:createHash('sha256').update(intent.lossGroups).digest('hex'),at:'2026-12-04T14:08:00Z'}:
     {...base,kind:'SETTLE_COMMITTED',receipt:receiptIdentity(readReceipt(db.prepare('SELECT body FROM durable_receipt').get().body)).receipt};
 }finally{db.close();}
 if(!host.startRecovery())throw new Error('Failed recovery launch');
 await until(()=>host.state==='READY');
 if(!host.requestRecovery(action))throw new Error('Failed recovery request');
 if(cut==='COMMITTED_RECOVERY'||cut==='KNOWN_LOSS_COMMITTED'){
   await until(()=>existsSync(marker));await new Promise(resolve=>setTimeout(resolve,30000));
 } else {
   await until(()=>!!host.recoveryConfirmation);
   if(cut==='BEFORE_ACCOUNTING')pause();
   else {
     if(host.reconcileHostAccounting(host.hostRecoveryAccounting.epoch.id,host.recoveryConfirmation)!=='RECONCILED')
       throw new Error('Accounting refused');
     const retained=readRetainedSettlement(host.recoveryConfirmation.terminal,true);
     const session=randomUUID();
     if(!host.requestRebaseline({authorization:randomUUID(),operation:randomUUID(),generation:retained.generation,
          watermark:retained.sequence,terminal:retained.seal,prior:'fixture',session,
          symbols:['SPY'],at:'2026-12-04T14:10:00Z'}))throw new Error('Rebaseline refused');
     if(cut!=='RESUMED_SETTLED'){await until(()=>existsSync(marker));await new Promise(resolve=>setTimeout(resolve,30000));}
     else {
       await until(()=>host.rebaselineConfirmation?.result==='COMPLETE');
       const item={...${JSON.stringify(quote(1302))},sessionId:session,observedAt:'2026-12-04T14:12:00Z',receivedAt:'2026-12-04T14:12:01Z'};
       if(host.admitObservation(item)!=='ACCEPTED')throw new Error('Resumed admission refused');
       await until(()=>host.observationStatus.durableAcknowledged===2n&&!host.observationStatus.pendingSettlement);
       pause();
     }
   }
 }
}
`;
      const monitor = spawn(process.execPath, ['--input-type=module', '--eval', hostSource], {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let errors = '';
      monitor.stderr.on('data', (chunk: Buffer) => {
        errors += chunk.toString();
      });
      const replacement = launch(
        dir,
        'normal',
        false,
        0,
        undefined,
        [],
        'whole-host',
        false,
        true,
        wal,
      ).host;
      let priorPid: number | undefined;
      const exitChild = async () => {
        if (priorPid === undefined) return;
        const pid = priorPid;
        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
        await until(() => {
          try {
            process.kill(pid, 0);
            return false;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
            throw error;
          }
        });
        priorPid = undefined;
      };
      try {
        await until(() => existsSync(marker) || monitor.exitCode !== null);
        expect(existsSync(marker), sample.cut + ' ' + errors).toBe(true);
        const prior = JSON.parse(readFileSync(identity, 'utf8')) as { pid: number; epoch: string };
        priorPid = prior.pid;
        const exited = once(monitor, 'exit');
        expect(monitor.kill('SIGKILL')).toBe(true);
        await exited;
        await exitChild();
        const report = await inspectReplacement(replacement);
        expect(report.inspection).toMatchObject({
          status: 'AVAILABLE',
          watermark: sample.watermark,
          unresolved: sample.outcome === null ? null : { outcome: sample.outcome },
        });
        expect(replacement.hostRecoveryAccounting?.epoch.id).not.toBe(prior.epoch);
        expect(replacement.hostRecoveryAccounting).toMatchObject({
          priorVolatileAccounting: 'UNAVAILABLE',
          externalLoss: 'UNKNOWN',
        });
        expect(replacement.observationStatus).toMatchObject({
          admitted: 0n,
          durableAcknowledged: 0n,
          durableKnownLoss: 0n,
        });
        if (sample.cut.startsWith('REBASELINE'))
          expect(report.checkpoint).toMatchObject({
            complete: sample.cut === 'REBASELINE_COMPLETE',
            cursor: sample.cut === 'REBASELINE_CHECKPOINT' ? 0 : 1,
          });
        if (sample.cut === 'RESUMED_SETTLED')
          expect(report.checkpoint).toMatchObject({ complete: true, cursor: 1 });
        if (sample.cut === 'REBASELINE_CHUNK') {
          const history = report.inspection;
          if (history.status !== 'AVAILABLE' || !history.last || !report.checkpoint)
            throw new Error('Missing replacement checkpoint evidence');
          const terminal = readRetainedSettlement(history.last, true);
          if (terminal.v !== 2) throw new Error('Missing committed recovery evidence');
          const reply = await recoveryReply(replacement, {
            kind: 'RECONCILE',
            authorization: randomUUID(),
            generation: terminal.generation,
            sequence: terminal.sequence,
            count: terminal.count,
            bytes: terminal.bytes,
            digest: terminal.digest,
            binding: terminal.binding,
            receipt: terminal.receipt,
            seal: terminal.seal,
          });
          const epoch = replacement.hostRecoveryAccounting?.epoch.id;
          if (!epoch) throw new Error('Missing replacement epoch');
          expect(replacement.reconcileHostAccounting(epoch, reply)).toBe('RECONCILED');
          const session = report.checkpoint.session;
          expect(
            replacement.requestRebaseline({
              authorization: randomUUID(),
              operation: report.checkpoint.operation,
              generation: terminal.generation,
              watermark: terminal.sequence,
              terminal: terminal.seal,
              prior: 'fixture',
              session,
              at: '2026-12-04T14:10:00Z',
              symbols: ['SPY'],
            }),
          ).toBe(true);
          await until(
            () =>
              replacement.rebaselineConfirmation !== undefined || replacement.state === 'FAILED',
          );
          expect(replacement.rebaselineConfirmation?.result).toBe('COMPLETE');
          observe(replacement, {
            ...quote(1399),
            sessionId: session,
            observedAt: '2026-12-04T14:12:00Z',
            receivedAt: '2026-12-04T14:12:01Z',
          });
          await waitSettled(replacement, 1n);
          expect(state(dir)).toMatchObject({
            watermark: 2,
            generation: terminal.generation,
            observations: 2,
          });
          expect(replacement.observationStatus).toMatchObject({
            admitted: 1n,
            durableAcknowledged: 1n,
          });
        }
      } finally {
        if (monitor.exitCode === null && monitor.signalCode === null) {
          const exited = once(monitor, 'exit');
          if (monitor.kill('SIGKILL')) await exited;
        }
        await exitChild();
        if (replacement.awaitingExit) await stop(replacement);
        rmSync(dir, { recursive: true });
      }
    }
  };
}
actual(
  'W04C-R4 preserves durable facts across whole-host recovery and resumption cuts',
  exerciseWholeHostQualification(false),
  90000,
);
actual(
  'W05B preserves whole-host recovery and replacement settlement under WAL FULL',
  exerciseWholeHostQualification(true),
  90000,
);

actual(
  'W05B reconciles idle WAL writers across repeated interruptions',
  () => idleActivation(undefined, true, true),
  35000,
);
