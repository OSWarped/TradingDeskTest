import { performance } from 'node:perf_hooks';
import {
  encodeDispatch,
  encodeObservation,
  matchesBatch,
  observationLimits,
  type BatchIdentity,
  type BatchReply,
} from './observation-protocol.js';

import {
  lastSettlement,
  matchesSettlement,
  type DurableReceipt,
  type LastSettlement,
  type SettlementIdentity,
} from './durable-receipt.js';
import type { readRetainedSettlement } from './recovery-action.js';

interface Entry {
  readonly text: string;
  readonly bytes: number;
  readonly admittedAt: number;
}
interface Flight {
  readonly identity: BatchIdentity;
  readonly dispatchedAt: number;
  received: boolean;
}

export class SyntheticObservationQueue {
  private readonly waiting: Entry[] = [];
  private admitting = false;
  private flight: Flight | undefined;
  private bytes = 0;
  private admitted = 0n;
  private rejectedAdmission = 0n;
  private completed = 0n;
  private abandoned = 0n;
  private rejectedDispatch = 0n;
  private uncertain = 0n;
  private uncertainFlight: Flight | undefined;
  private sequence = 0;
  private durableAcknowledged = 0n;
  private inserted = 0n;
  private durableKnownLoss = 0n;
  private pendingSettlement: LastSettlement | undefined;
  private lastConfirmedSettlement: LastSettlement | undefined;
  private reconciledTerminal: ReturnType<typeof readRetainedSettlement> | undefined;
  private pressure = false;
  private highWater = 0;
  private maxResidenceMs = 0;
  private lastBatch:
    | Readonly<{
        bytes: number;
        frameBytes: number;
        encodeMs: number;
        receivedMs: number | null;
        terminalMs: number | null;
        childDecodeUs: number | null;
        childRss: number | null;
        writeCallbackMs: number | null;
        durableAckMs?: number;
        accountingRetirementMs?: number;
        settlementConfirmedMs?: number;
      }>
    | undefined;

  get hasFlight() {
    return this.flight !== undefined;
  }
  get hasWaiting() {
    return this.waiting.length > 0;
  }
  get fullBatch() {
    return this.waiting.length >= observationLimits.batchCount;
  }
  get unresolved() {
    return this.uncertain > 0n || (this.pendingSettlement !== undefined && !this.flight);
  }

  status() {
    return {
      admitted: this.admitted,
      rejectedAdmission: this.rejectedAdmission,
      queued: this.waiting.length,
      forming: 0,
      inFlight: this.flight?.received ? 0 : (this.flight?.identity.count ?? 0),
      childReceived:
        this.flight?.received && !this.pendingSettlement ? this.flight.identity.count : 0,
      durableAcknowledged: this.durableAcknowledged,
      durableInserted: this.inserted,
      durableDuplicates: this.durableAcknowledged - this.inserted,
      durableKnownLoss: this.durableKnownLoss,
      pendingSettlement: this.pendingSettlement && { ...this.pendingSettlement },
      syntheticCompleted: this.completed,
      abandoned: this.abandoned,
      rejectedDispatch: this.rejectedDispatch,
      uncertain: this.uncertain,
      uncertainBatch: this.uncertainFlight && {
        identity: { ...this.uncertainFlight.identity },
        lastConfirmed: this.uncertainFlight.received ? 'CHILD_RECEIVED' : 'DISPATCH_ATTEMPTED',
      },
      encodedBytes: this.bytes,
      queueHighWater: this.highWater,
      oldestQueuedMs: this.waiting[0] ? performance.now() - this.waiting[0].admittedAt : 0,
      maxResidenceMs: this.maxResidenceMs,
      backpressure: this.pressure,
      lastBatch: this.lastBatch,
    };
  }

  admit(input: unknown, available: () => boolean): 'ACCEPTED' | 'FULL' | 'INVALID' | 'UNAVAILABLE' {
    const isOpen = () => available() && !this.unresolved;
    if (this.admitting || !isOpen()) {
      this.rejectedAdmission++;
      return 'UNAVAILABLE';
    }
    if (this.atCountLimit()) {
      this.rejectedAdmission++;
      return 'FULL';
    }
    this.admitting = true;
    try {
      let text: string;
      try {
        text = encodeObservation(input);
      } catch {
        this.rejectedAdmission++;
        return 'INVALID';
      }
      // Only the validated immutable string survives caller-controlled access.
      // The lifecycle predicate is supplied by the host, not the observation.
      if (!isOpen()) {
        this.rejectedAdmission++;
        return 'UNAVAILABLE';
      }
      const bytes = Buffer.byteLength(text) + 1;
      if (this.atCountLimit() || this.bytes + bytes + 1 > observationLimits.queueBytes) {
        this.rejectedAdmission++;
        return 'FULL';
      }
      this.waiting.push({ text, bytes, admittedAt: performance.now() });
      this.bytes += bytes;
      this.admitted++;
      this.highWater = Math.max(this.highWater, this.waiting.length);
      this.updatePressure();
      return 'ACCEPTED';
    } finally {
      this.admitting = false;
    }
  }

  private atCountLimit() {
    const retained = this.pendingSettlement ? undefined : (this.flight ?? this.uncertainFlight);
    return this.waiting.length + (retained?.identity.count ?? 0) >= observationLimits.queueCount;
  }

  resetGeneration(sequence?: number) {
    if (
      sequence !== undefined &&
      (!Number.isSafeInteger(sequence) ||
        sequence < 0 ||
        sequence >= Number.MAX_SAFE_INTEGER ||
        this.flight ||
        this.unresolved)
    )
      throw new Error('BATCH_SEQUENCE_REJECTED');
    this.sequence = sequence ?? 0;
  }

  dispatch(pid: number, generation: string, launch?: string): string {
    if (this.flight || !this.hasWaiting || this.unresolved) throw new Error('BATCH_UNAVAILABLE');
    const items: string[] = [];
    let bytes = 1;
    const started = performance.now();
    for (const entry of this.waiting) {
      if (
        items.length === observationLimits.batchCount ||
        bytes + entry.bytes > observationLimits.batchBytes
      )
        break;
      bytes += entry.bytes;
      items.push(entry.text);
      this.maxResidenceMs = Math.max(this.maxResidenceMs, started - entry.admittedAt);
    }
    const { identity, frame } = encodeDispatch(pid, generation, this.sequence + 1, items, launch);
    this.sequence = identity.sequence;
    this.waiting.splice(0, items.length);
    this.flight = { identity, received: false, dispatchedAt: performance.now() };
    this.lastBatch = {
      bytes,
      frameBytes: Buffer.byteLength(frame),
      encodeMs: performance.now() - started,
      receivedMs: null,
      terminalMs: null,
      childDecodeUs: null,
      childRss: null,
      writeCallbackMs: null,
    };
    return frame;
  }

  writeFinished() {
    if (this.lastBatch && this.flight)
      this.lastBatch = {
        ...this.lastBatch,
        writeCallbackMs: performance.now() - this.flight.dispatchedAt,
      };
  }

  receive(reply: BatchReply): 'RECEIVED' | 'TERMINAL' | 'FAILED' | 'PINNED' {
    const flight = this.flight;
    if (!flight || !matchesBatch(flight.identity, reply)) throw new Error('BATCH_REPLY_REJECTED');
    if ((reply.type === 'BATCH_RECEIVED' || reply.type === 'BATCH_REJECTED') === flight.received)
      throw new Error('BATCH_REPLY_ORDER_REJECTED');
    const elapsed = performance.now() - flight.dispatchedAt;
    if (reply.type === 'BATCH_RECEIVED') {
      flight.received = true;
      if (this.lastBatch)
        this.lastBatch = {
          ...this.lastBatch,
          receivedMs: elapsed,
          childDecodeUs: reply.decodeUs,
          childRss: reply.rss,
        };
      return 'RECEIVED';
    }
    if (reply.type === 'SYNTHETIC_FAILURE') return 'FAILED';
    if (reply.type === 'DURABLE_EFFECTS_RECORDED') {
      if (this.lastBatch)
        this.lastBatch = { ...this.lastBatch, terminalMs: elapsed, childRss: reply.rss };
      return 'PINNED';
    }
    if (reply.type === 'BATCH_REJECTED') this.rejectedDispatch += BigInt(flight.identity.count);
    else this.completed += BigInt(flight.identity.count);
    if (this.lastBatch)
      this.lastBatch = { ...this.lastBatch, terminalMs: elapsed, childRss: reply.rss };
    this.releaseFlight();
    return 'TERMINAL';
  }

  receiptRequest() {
    if (!this.flight?.received || this.pendingSettlement) return undefined;
    const { generation, sequence, digest, count, bytes } = this.flight.identity;
    return { generation, sequence, digest, count, bytes };
  }

  acknowledge(receipt: DurableReceipt) {
    const start = performance.now();
    const claimed = lastSettlement(receipt);
    if (this.lastConfirmedSettlement && matchesSettlement(this.lastConfirmedSettlement, claimed))
      return 'DUPLICATE';
    const flight = this.flight;
    if (
      !flight?.received ||
      !matchesSettlement(claimed, { ...flight.identity, receipt: claimed.receipt })
    )
      throw new Error('DURABLE_ACK_REJECTED');
    if (this.pendingSettlement) {
      if (!matchesSettlement(this.pendingSettlement, claimed))
        throw new Error('DURABLE_ACK_REJECTED');
      return 'DUPLICATE';
    }
    this.pendingSettlement = claimed;
    this.durableAcknowledged += BigInt(receipt.count);
    this.inserted += BigInt(receipt.counters.inserted);
    this.bytes -= flight.identity.bytes - 1;
    this.updatePressure();
    if (this.lastBatch)
      this.lastBatch = {
        ...this.lastBatch,
        durableAckMs: start - flight.dispatchedAt,
        accountingRetirementMs: performance.now() - start,
      };
    return 'ACKNOWLEDGED';
  }

  confirm(identity: SettlementIdentity, seal: string, authorized: boolean) {
    if (
      this.lastConfirmedSettlement &&
      matchesSettlement(this.lastConfirmedSettlement, identity) &&
      this.lastConfirmedSettlement.seal === seal
    )
      return false;
    const pending = this.pendingSettlement;
    if (
      !authorized ||
      !this.flight ||
      !pending ||
      !matchesSettlement(pending, identity) ||
      pending.seal !== seal
    )
      throw new Error('DURABLE_SETTLEMENT_REJECTED');
    this.lastConfirmedSettlement = pending;
    this.reconciledTerminal = undefined;
    this.pendingSettlement = undefined;
    if (this.lastBatch)
      this.lastBatch = {
        ...this.lastBatch,
        settlementConfirmedMs: performance.now() - this.flight.dispatchedAt,
      };
    this.flight = undefined;
    this.updatePressure();
    return true;
  }

  abandonWaiting() {
    this.abandoned += BigInt(this.waiting.length);
    this.waiting.length = 0;
    const retained = this.pendingSettlement ? undefined : (this.flight ?? this.uncertainFlight);
    this.bytes = retained ? retained.identity.bytes - 1 : 0;
    this.updatePressure();
  }

  reconcileInterrupted(terminal: ReturnType<typeof readRetainedSettlement>): boolean {
    if (this.flight) return false;
    const pending = this.pendingSettlement;
    if (pending) {
      if (
        terminal.v === 3 ||
        !matchesSettlement(pending, terminal) ||
        pending.binding !== terminal.binding ||
        pending.epoch !== terminal.epoch
      )
        return false;
      // ACK already retired the input counters. Only its settlement pin is outstanding.
      this.pendingSettlement = undefined;
      this.reconciledTerminal = terminal;
      if (terminal.v === 1) this.lastConfirmedSettlement = terminal;
      return true;
    }
    const identity = this.uncertainFlight?.identity;
    if (!identity && this.uncertain === 0n) {
      const retained = this.reconciledTerminal ?? this.lastConfirmedSettlement;
      return retained?.seal === terminal.seal;
    }
    if (
      terminal.v === 1 ||
      !identity ||
      this.uncertain !== BigInt(identity.count) ||
      identity.generation !== terminal.generation ||
      identity.sequence !== terminal.sequence ||
      identity.digest !== terminal.digest ||
      identity.count !== terminal.count ||
      identity.bytes !== terminal.bytes
    )
      return false;
    this.uncertain -= BigInt(identity.count);
    this.uncertainFlight = undefined;
    this.reconciledTerminal = terminal;
    if (terminal.v === 2) {
      this.durableAcknowledged += BigInt(identity.count);
      this.inserted += BigInt(terminal.counters.inserted);
    } else {
      this.durableKnownLoss += BigInt(identity.count);
    }
    this.bytes -= identity.bytes - 1;
    this.updatePressure();
    return true;
  }

  interrupt() {
    this.abandonWaiting();
    if (!this.flight) return;
    if (this.pendingSettlement) {
      this.flight = undefined;
      this.updatePressure();
      return;
    }
    this.uncertain += BigInt(this.flight.identity.count);
    this.uncertainFlight = this.flight;
    this.flight = undefined;
    this.updatePressure();
  }

  private releaseFlight() {
    this.bytes -= (this.flight?.identity.bytes ?? 1) - 1;
    this.flight = undefined;
    this.updatePressure();
  }

  private updatePressure() {
    const ratio = Math.max(
      this.bytes / observationLimits.queueBytes,
      (this.waiting.length + (this.flight?.identity.count ?? 0)) / observationLimits.queueCount,
    );
    this.pressure = ratio >= (this.pressure ? 0.5 : 0.8);
  }
}
