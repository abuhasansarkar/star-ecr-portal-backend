import assert from "node:assert/strict";
import { checkoutFingerprint, verifyReplay, requirePilotCheckout, requirePilotTender, rejectParallelFiscalWrite } from "../src/services/pilotPolicy.js";

const device = { branchId: "north" };
assert.throws(() => requirePilotCheckout(device, {}, ""), { statusCode: 400 });
assert.throws(() => requirePilotCheckout(device, {branchId: "east"}, "01234567"), { statusCode: 409 });
requirePilotCheckout(device, {}, "01234567");
const row = {checkoutFingerprint: checkoutFingerprint({lines:[{qty:1, price:5}], amount:5})};
verifyReplay(row, {amount:5, lines:[{price:5,qty:1}]});
verifyReplay({}, {amount:7});
assert.throws(() => verifyReplay(row, {amount:6, lines:[{price:5,qty:1}]}), { statusCode:409 });
requirePilotTender({code:"CASH", isDigital:false}, {});
requirePilotTender({code:"CARD", isDigital:true}, {paymentIntentId:"a"});
for (const code of ["CARD", "MOBILEPAY"]) assert.throws(() => requirePilotTender({code, isDigital:true}, {}), {statusCode:409});
process.env.ECR_PILOT_MERCHANT_IDS = "example, pilot";
for (const id of ["pilot", "legacy"]) {
  let called = false;
  rejectParallelFiscalWrite({user:{id}}, null, err => {
    called = true;
    assert.equal(err?.statusCode, id === "pilot" ? 409 : undefined);
  });
  assert.ok(called);
}
console.log("Pilot policy checks passed");
