import assert from "node:assert/strict";
import test from "node:test";
import {
  createTransferJournalLines,
  getAccountNetMovement,
  parseShekelAmountToMinorUnits,
  validateBalancedJournal,
  validateCollectionAllocations,
} from "../../lib/finance/ledger-rules.ts";

test("parses shekel values into integer agorot without floating point", () => {
  assert.equal(parseShekelAmountToMinorUnits("12"), 1200);
  assert.equal(parseShekelAmountToMinorUnits("12.5"), 1250);
  assert.equal(parseShekelAmountToMinorUnits("12.05"), 1205);
});

test("rejects zero, negative, malformed, and over-precision money amounts", () => {
  for (const value of ["0", "-1", "1.005", "1,25", "1e3", ""]) {
    assert.throws(() => parseShekelAmountToMinorUnits(value));
  }
});

test("validates a balanced double-entry journal", () => {
  assert.deepEqual(validateBalancedJournal([
    { accountId: "cash", debitMinor: 5000, creditMinor: 0 },
    { accountId: "receivable", debitMinor: 0, creditMinor: 5000 },
  ]), { debitMinor: 5000, creditMinor: 5000, lineCount: 2 });
});

test("rejects unbalanced, one-sided, empty-account, and single-line journals", () => {
  assert.throws(() => validateBalancedJournal([
    { accountId: "cash", debitMinor: 5000, creditMinor: 0 },
    { accountId: "receivable", debitMinor: 0, creditMinor: 4999 },
  ]), /not balanced/);
  assert.throws(() => validateBalancedJournal([
    { accountId: "cash", debitMinor: 100, creditMinor: 100 },
    { accountId: "receivable", debitMinor: 0, creditMinor: 200 },
  ]), /exactly one positive side/);
  assert.throws(() => validateBalancedJournal([
    { accountId: " ", debitMinor: 100, creditMinor: 0 },
    { accountId: "receivable", debitMinor: 0, creditMinor: 100 },
  ]), /account ID/);
  assert.throws(() => validateBalancedJournal([
    { accountId: "cash", debitMinor: 100, creditMinor: 0 },
  ]), /at least two lines/);
});

test("creates a balanced transfer with the destination debited and source credited", () => {
  const lines = createTransferJournalLines("cash", "bank", 3500);
  assert.deepEqual(lines, [
    { accountId: "bank", debitMinor: 3500, creditMinor: 0 },
    { accountId: "cash", debitMinor: 0, creditMinor: 3500 },
  ]);
  assert.deepEqual(validateBalancedJournal(lines), {
    debitMinor: 3500,
    creditMinor: 3500,
    lineCount: 2,
  });
  assert.equal(getAccountNetMovement(lines, "bank"), 3500);
  assert.equal(getAccountNetMovement(lines, "cash"), -3500);
});

test("rejects transfers between the same account or with invalid amounts", () => {
  assert.throws(() => createTransferJournalLines("cash", "cash", 500));
  assert.throws(() => createTransferJournalLines("cash", "bank", 0));
  assert.throws(() => createTransferJournalLines("cash", "bank", 1.5));
});

test("allows partial collection allocation but never over-allocation", () => {
  assert.deepEqual(validateCollectionAllocations(5000, [
    { receivableId: "due-a", amountMinor: 2000 },
    { receivableId: "due-b", amountMinor: 1500 },
  ]), { allocatedMinor: 3500, unallocatedMinor: 1500 });
  assert.throws(() => validateCollectionAllocations(1000, [
    { receivableId: "due-a", amountMinor: 700 },
    { receivableId: "due-b", amountMinor: 400 },
  ]), /cannot exceed/);
});

test("rejects duplicate receivables and invalid allocation amounts", () => {
  assert.throws(() => validateCollectionAllocations(1000, [
    { receivableId: "due-a", amountMinor: 200 },
    { receivableId: "due-a", amountMinor: 300 },
  ]), /unique receivables/);
  assert.throws(() => validateCollectionAllocations(1000, [
    { receivableId: "due-a", amountMinor: 0 },
  ]), /positive safe integer/);
});
