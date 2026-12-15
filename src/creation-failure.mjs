// Only this exact native validation branch runs before Desktop creates a thread.
// A transport timeout or an arbitrary failed receipt is not evidence of non-delivery.
export function validationRejected(fault, model, effort) {
  return Boolean(model && effort && fault?.code === 'NATIVE_DISPATCH_FAILED' &&
    fault.message === `create_thread could not validate reasoning effort "${effort}" for model "${model}". Use a model and reasoning combination listed in the tool description, or omit thinking.`);
}

// Relay 2.7.11 defaults to checking Claude + Codex even for a Codex-only
// reservation. Only recover the known pre-creation error, never a success.
export function verifiedRejection(exception, native, receipts, account, args, projectId) {
  if (exception.code !== 'NATIVE_DISPATCH_FAILED' ||
      exception.message !== 'Native creation receipt binding mismatch' ||
      !receipts?.NativeCreationReceipts || !native.resolveRelayThreadId) return;
  const reader = new receipts.NativeCreationReceipts({ accountProviders: ['codex'] });
  const row = reader.read(args.receiptId, { codex: account }, args.requestHash);
  if (row?.state === 'failed' && row.executorThreadId === native.resolveRelayThreadId().threadId &&
      row.args.target?.projectId === projectId && validationRejected(row.error, row.args.model, row.args.thinking)) {
    return { status: 'failed', error: row.error };
  }
}
