export type JournalLineInput = {
  accountId: string;
  debitMinor: number;
  creditMinor: number;
};

export type JournalTotals = {
  debitMinor: number;
  creditMinor: number;
  lineCount: number;
};

export type CollectionAllocation = {
  receivableId: string;
  amountMinor: number;
};

/** Parse a human-entered shekel amount into agorot without floating-point math. */
export function parseShekelAmountToMinorUnits(input: string): number {
  const value = input.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) {
    throw new TypeError("Amount must be a non-negative shekel value with at most two decimal places.");
  }
  const [whole, fraction = ""] = value.split(".");
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(minor) || minor <= 0) {
    throw new RangeError("Amount must be a positive safe integer number of agorot.");
  }
  return minor;
}

function assertPositiveMinorUnits(amount: number, label: string): void {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new RangeError(label + " must be a positive safe integer number of agorot.");
  }
}

/**
 * Validate one journal before it is posted. Every line affects exactly one
 * side, and the whole journal must balance. Use integer minor units only.
 */
export function validateBalancedJournal(lines: readonly JournalLineInput[]): JournalTotals {
  if (!Array.isArray(lines) || lines.length < 2) {
    throw new TypeError("A journal requires at least two lines.");
  }

  let debitMinor = 0;
  let creditMinor = 0;

  for (const line of lines) {
    if (typeof line.accountId !== "string" || !line.accountId.trim()) {
      throw new TypeError("Every journal line requires an account ID.");
    }
    if (!Number.isSafeInteger(line.debitMinor) || line.debitMinor < 0
        || !Number.isSafeInteger(line.creditMinor) || line.creditMinor < 0) {
      throw new RangeError("Debit and credit amounts must be non-negative safe integers.");
    }
    if ((line.debitMinor > 0) === (line.creditMinor > 0)) {
      throw new TypeError("Each journal line must contain exactly one positive side: debit or credit.");
    }

    debitMinor += line.debitMinor;
    creditMinor += line.creditMinor;
    if (!Number.isSafeInteger(debitMinor) || !Number.isSafeInteger(creditMinor)) {
      throw new RangeError("Journal total exceeds the safe integer amount range.");
    }
  }

  if (debitMinor !== creditMinor) {
    throw new Error("Journal is not balanced: total debits must equal total credits.");
  }

  return { debitMinor, creditMinor, lineCount: lines.length };
}

/** Build a balanced internal transfer: debit destination, credit source. */
export function createTransferJournalLines(
  sourceAccountId: string,
  destinationAccountId: string,
  amountMinor: number,
): JournalLineInput[] {
  if (!sourceAccountId.trim() || !destinationAccountId.trim()) {
    throw new TypeError("Source and destination account IDs are required.");
  }
  if (sourceAccountId === destinationAccountId) {
    throw new TypeError("A transfer must use two different accounts.");
  }
  assertPositiveMinorUnits(amountMinor, "Transfer amount");

  return [
    { accountId: destinationAccountId, debitMinor: amountMinor, creditMinor: 0 },
    { accountId: sourceAccountId, debitMinor: 0, creditMinor: amountMinor },
  ];
}

/** Net movement using the signed debit-minus-credit convention. */
export function getAccountNetMovement(
  lines: readonly JournalLineInput[],
  accountId: string,
): number {
  if (!accountId.trim()) throw new TypeError("Account ID is required.");
  let total = 0;
  for (const line of lines) {
    if (line.accountId === accountId) total += line.debitMinor - line.creditMinor;
  }
  if (!Number.isSafeInteger(total)) throw new RangeError("Account movement exceeds the safe integer range.");
  return total;
}

/**
 * Validate allocation of a confirmed collection to receivables. A partial
 * allocation is allowed; excess allocations and duplicate receivable targets
 * are not. Approval state and persistence are enforced by the server.
 */
export function validateCollectionAllocations(
  collectionAmountMinor: number,
  allocations: readonly CollectionAllocation[],
): { allocatedMinor: number; unallocatedMinor: number } {
  assertPositiveMinorUnits(collectionAmountMinor, "Collection amount");
  const seenReceivables = new Set<string>();
  let allocatedMinor = 0;

  for (const allocation of allocations) {
    if (!allocation.receivableId.trim() || seenReceivables.has(allocation.receivableId)) {
      throw new TypeError("Collection allocations must reference unique receivables.");
    }
    seenReceivables.add(allocation.receivableId);
    assertPositiveMinorUnits(allocation.amountMinor, "Allocation amount");
    allocatedMinor += allocation.amountMinor;
    if (!Number.isSafeInteger(allocatedMinor)) {
      throw new RangeError("Allocated collection amount exceeds the safe integer range.");
    }
  }

  if (allocatedMinor > collectionAmountMinor) {
    throw new Error("Collection allocations cannot exceed the confirmed collection amount.");
  }

  return {
    allocatedMinor,
    unallocatedMinor: collectionAmountMinor - allocatedMinor,
  };
}


/** Reverse an approved balanced journal by swapping every debit and credit. */
export function createReversalJournalLines(
  originalLines: readonly JournalLineInput[],
): JournalLineInput[] {
  validateBalancedJournal(originalLines);
  return originalLines.map((line) => ({
    accountId: line.accountId,
    debitMinor: line.creditMinor,
    creditMinor: line.debitMinor,
  }));
}

/** Aggregate multiple lines into one signed movement per account. */
export function aggregateAccountMovements(
  lines: readonly JournalLineInput[],
): Map<string, number> {
  validateBalancedJournal(lines);
  const totals = new Map<string, number>();
  for (const line of lines) {
    const previous = totals.get(line.accountId) ?? 0;
    const next = previous + line.debitMinor - line.creditMinor;
    if (!Number.isSafeInteger(next)) {
      throw new RangeError("Account movement exceeds the safe integer amount range.");
    }
    totals.set(line.accountId, next);
  }
  return totals;
}
