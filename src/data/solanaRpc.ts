import { logger } from '../utils/logger';

export interface RpcResponse<T> {
  jsonrpc: '2.0';
  id: number | string;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * MB-00C-R1 (C-02): the discriminated send-outcome contract. A broadcast
 * submission has THREE possible outcomes — never a nullable "maybe failed".
 */
export type RpcSendOutcome =
  | { kind: 'ACCEPTED'; signature: string }
  | {
      kind: 'DEFINITIVELY_REJECTED';
      /** Machine-readable documented reason (e.g. BLOCKHASH_NOT_FOUND). */
      reason: string;
      evidence: { rpcCode: number; rpcMessage?: string };
    }
  | {
      kind: 'AMBIGUOUS';
      /** Machine-readable ambiguous classification (never a FAILED verdict). */
      reason: string;
      evidence: { httpStatus?: number; detail?: string };
    };

// MB-00C-R2: a node's RPC error is not authoritative evidence of
// historical non-landing. -32002 is generic preflight failure (including
// a blockhash unavailable to a lagged node), not a chain-wide expiry proof.
// All errors after send initiation preserve the unresolved obligation.
/**
 * Minimal JSON-RPC client. Only the methods we need. No extra deps.
 * VERIFY (Rule 30): Solana RPC method signatures are stable but
 * occasionally add params. Confirm against docs.solana.com.
 */
export class SolanaRpcClient {
  private nextId = 1;

  constructor(
    private readonly rpcUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async getTransaction(
    signature: string,
    opts: {
      encoding?: 'json' | 'jsonParsed' | 'base58' | 'base64';
      commitment?: 'processed' | 'confirmed' | 'finalized';
      maxSupportedTransactionVersion?: number;
    } = {},
  ): Promise<unknown | null> {
    const body = {
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'getTransaction',
      params: [
        signature,
        {
          encoding: opts.encoding ?? 'jsonParsed',
          commitment: opts.commitment ?? 'confirmed',
          maxSupportedTransactionVersion: opts.maxSupportedTransactionVersion ?? 0,
        },
      ],
    };
    try {
      const res = await this.fetchImpl(this.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        logger.warn(
          { event: 'RPC_HTTP_ERROR', status: res.status, method: 'getTransaction', signature },
          'RPC HTTP error',
        );
        return null;
      }
      const json = (await res.json()) as RpcResponse<unknown>;
      if (json.error) {
        logger.warn(
          { event: 'RPC_ERROR', method: 'getTransaction', error: json.error, signature },
          'RPC returned error',
        );
        return null;
      }
      return json.result ?? null;
    } catch (err) {
      logger.error({ event: 'RPC_FETCH_ERROR', method: 'getTransaction', err }, 'RPC fetch threw');
      return null;
    }
  }

  async getLatestBlockhash(): Promise<string | null> {
    const body = {
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'getLatestBlockhash',
      params: [],
    };
    try {
      const res = await this.fetchImpl(this.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as RpcResponse<{ value?: { blockhash?: string } }>;
      return json.result?.value?.blockhash ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Raw base64 data of an Address Lookup Table account (audit fix #2: the
   * swap-tx guard must resolve v0 lookup tables to validate EVERY program id
   * and account). Returns null for any error, wrong owner, or wrong
   * encoding — the caller fails closed.
   */
  async getAddressLookupTable(key: string): Promise<{ data: string } | null> {
    const body = {
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'getAccountInfo',
      params: [key, { encoding: 'base64' }],
    };
    try {
      const res = await this.fetchImpl(this.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as RpcResponse<{
        value?: { data?: [string, string]; owner?: string } | null;
      }>;
      const acc = json.result?.value;
      if (!acc || !Array.isArray(acc.data) || acc.data[1] !== 'base64') return null;
      if (acc.owner !== 'AddressLookupTab1e1111111111111111111111111') return null;
      return { data: acc.data[0] };
    } catch {
      return null;
    }
  }

  /**
   * Simulates a signed, serialized transaction. Returns the simulation error
   * (null when the simulation succeeded) plus logs. Rule 11: SIMULATE is a
   * mandatory stage before SUBMIT.
   */
  async simulateTransaction(
    signedTxB64: string,
    commitment: 'processed' | 'confirmed' | 'finalized' = 'confirmed',
  ): Promise<{ err: unknown; logs: string[] } | null> {
    const body = {
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'simulateTransaction',
      params: [
        signedTxB64,
        { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: false, commitment },
      ],
    };
    try {
      const res = await this.fetchImpl(this.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        logger.warn({ event: 'RPC_HTTP_ERROR', status: res.status, method: 'simulateTransaction' }, 'RPC HTTP error');
        return null;
      }
      const json = (await res.json()) as RpcResponse<{ value?: { err?: unknown; logs?: string[] } }>;
      if (json.error) {
        logger.warn({ event: 'RPC_ERROR', method: 'simulateTransaction', error: json.error }, 'RPC returned error');
        return null;
      }
      return {
        err: json.result?.value?.err ?? null,
        logs: json.result?.value?.logs ?? [],
      };
    } catch (err) {
      logger.error({ event: 'RPC_FETCH_ERROR', method: 'simulateTransaction', err }, 'RPC fetch threw');
      return null;
    }
  }

  /**
   * R2: after send initiation all provider errors, disconnects and malformed
   * responses preserve the signed identity as AMBIGUOUS. An RPC success is
   * only acceptance, not landing. The definitive outcome type is reserved for
   * separately verified chain evidence, never a code-only node error.
   */
  async sendTransactionOutcome(
    signedTxB64: string,
    opts: { skipPreflight?: boolean; maxRetries?: number } = {},
  ): Promise<RpcSendOutcome> {
    const body = {
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'sendTransaction',
      params: [
        signedTxB64,
        {
          encoding: 'base64',
          skipPreflight: opts.skipPreflight ?? true,
          maxRetries: opts.maxRetries ?? 0,
          preflightCommitment: 'confirmed',
        },
      ],
    };
    let res: Response;
    try {
      res = await this.fetchImpl(this.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (err) {
      // Disconnect / timeout: we do not know whether the submission reached
      // the network — ambiguous by definition (Rule 24).
      logger.error({ event: 'RPC_FETCH_ERROR', method: 'sendTransaction', err }, 'RPC fetch threw — submission state ambiguous');
      return { kind: 'AMBIGUOUS', reason: 'SEND_DISCONNECT_OR_TIMEOUT', evidence: { detail: String(err instanceof Error ? err.message : err).slice(0, 200) } };
    }
    if (!res.ok) {
      // MB-00C-R1 (C-02): a gateway/proxy failure (408/429/500/502/503/504…)
      // is NEVER authoritative evidence that the node rejected the
      // transaction — it may have been forwarded and accepted upstream.
      logger.warn({ event: 'RPC_HTTP_ERROR', status: res.status, method: 'sendTransaction' }, 'RPC HTTP error — submission state ambiguous');
      return { kind: 'AMBIGUOUS', reason: `SEND_HTTP_GATEWAY_FAILURE:${res.status}`, evidence: { httpStatus: res.status } };
    }
    let json: RpcResponse<string>;
    try {
      json = (await res.json()) as RpcResponse<string>;
    } catch (err) {
      // Malformed/absent response body: the submission state is unknown.
      logger.error({ event: 'RPC_MALFORMED_RESPONSE', method: 'sendTransaction', err }, 'sendTransaction response body could not be parsed — submission state ambiguous');
      return { kind: 'AMBIGUOUS', reason: 'SEND_MALFORMED_RESPONSE', evidence: { detail: String(err instanceof Error ? err.message : err).slice(0, 200) } };
    }
    if (!json || typeof json !== 'object' || Array.isArray(json) || (json.error && json.result !== undefined)) {
      return { kind: 'AMBIGUOUS', reason: 'SEND_MALFORMED_RESPONSE', evidence: { httpStatus: res.status } };
    }
    if (json.error) {
      const code = typeof json.error.code === 'number' ? json.error.code : null;
      const message = typeof json.error.message === 'string' ? json.error.message : '';
      // Every uncertain provider error is AMBIGUOUS — the transaction may
      // still land (the error does not document that the node refused it).
      logger.warn({ event: 'RPC_SEND_UNCERTAIN_ERROR', code, message }, 'RPC returned an uncertain send error — submission state ambiguous');
      return { kind: 'AMBIGUOUS', reason: 'SEND_UNCERTAIN_RPC_ERROR', evidence: { httpStatus: res.status, detail: `code=${code ?? 'unknown'}:${message.slice(0, 160)}` } };
    }
    if (typeof json.result === 'string' && json.result.trim() !== '') {
      return { kind: 'ACCEPTED', signature: json.result };
    }
    // A 200 response without a usable signature is a missing response.
    logger.warn({ event: 'RPC_SEND_MISSING_SIGNATURE', method: 'sendTransaction' }, 'sendTransaction returned no signature — submission state ambiguous');
    return { kind: 'AMBIGUOUS', reason: 'SEND_MISSING_SIGNATURE', evidence: { httpStatus: res.status } };
  }

  /**
   * Signature statuses. A slot can be missing (null entry) — the caller must
   * treat null entries as "not yet seen", never as failure. The RPC method
   * returns all commitment levels; the caller ranks them.
   */
  async getSignatureStatuses(
    signatures: string[],
  ): Promise<Array<{ confirmationStatus: string | null; err: unknown } | null> | null> {
    const body = {
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'getSignatureStatuses',
      params: [signatures, { searchHistory: true }],
    };
    try {
      const res = await this.fetchImpl(this.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as RpcResponse<{ value?: Array<Record<string, unknown> | null> }>;
      if (json.error) return null;
      const value = json.result?.value;
      if (!Array.isArray(value)) return null;
      return value.map((v) =>
        v == null
          ? null
          : {
              confirmationStatus: (v.confirmationStatus as string | undefined) ?? null,
              err: v.err ?? null,
            },
      );
    } catch (err) {
      logger.error({ event: 'RPC_FETCH_ERROR', method: 'getSignatureStatuses', err }, 'RPC fetch threw');
      return null;
    }
  }

  /** Token mint decimals (needed to convert human token units ↔ raw units). */
  async getTokenSupply(
    tokenMint: string,
  ): Promise<{ decimals: number } | null> {
    const body = {
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'getTokenSupply',
      params: [tokenMint],
    };
    try {
      const res = await this.fetchImpl(this.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as RpcResponse<{ value?: { decimals?: number } }>;
      if (json.error) return null;
      const decimals = json.result?.value?.decimals;
      return typeof decimals === 'number' ? { decimals } : null;
    } catch {
      return null;
    }
  }
}
