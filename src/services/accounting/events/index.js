/**
 * Every financial event StarPay books, in the order its lines appear on a voucher (debits from payments first).
 *
 * A handler is `{ key, mappingKeys, appliesTo(facts), build(facts, mapping) → { lines, problems } }`. A line is
 * `{ kind, text, accountNumber, vatCode, rateBps, amountOre }`, debit positive. To book a new kind of event (gift
 * cards, tips, deposits, invoices, card fees ...) once the portal records it: load its facts in facts.js, add a handler
 * here, and add its mapping keys to the validation and the mapping screen. Nothing else changes.
 */
import { cashEvents } from "./cash.js";
import { costOfSalesEvents, inventoryAdjustmentEvents } from "./inventory.js";
import { paymentEvents } from "./payments.js";
import { salesEvents } from "./sales.js";

export const EVENT_HANDLERS = [paymentEvents, salesEvents, cashEvents, costOfSalesEvents, inventoryAdjustmentEvents];
