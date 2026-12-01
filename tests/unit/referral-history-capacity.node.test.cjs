const test = require("node:test");
const assert = require("node:assert/strict");
const {groupReferralRecords, referralCapacity} = require("../../Repositories/Tags/modules/referral-reward.util");

// The QA99 case: nine distinct visible wallets and a tenth, already rewarded, historical friend.
const names = ["qa2013", "qa3", "qa2020", "qa2022", "qa2024", "qa2027", "qaref1", "2026qa", "qa95"];
const records = names.map(name => ({publicData: {tagName: `${name}.zelf`, type: "mainnet"}}));
test("historical rewarded friend is counted consistently with signup availability (#706)", () => {
  const capacity = referralCapacity(groupReferralRecords(records), new Set([...names, "qa94"].map(name => `${name}.zelf`)), 10);
  assert.equal(capacity.counted.size, 9);
  assert.equal(capacity.countedFriends, 10);
  assert.equal(capacity.archivedFriends, 1);
  assert.equal(capacity.spotsRemaining, 0);
  assert.equal(capacity.acceptsNewReferrals, false);
});
test("a wallet with real remaining capacity can still refer a friend", () => {
  const capacity = referralCapacity(groupReferralRecords(records.slice(0, 8)), new Set(["qa94.zelf"]), 10);
  assert.equal(capacity.countedFriends, 9);
  assert.equal(capacity.spotsRemaining, 1);
  assert.equal(capacity.acceptsNewReferrals, true);
});
test("hold, permanent and duplicate storage records consume one slot", () => {
  const duplicates = [...records, {publicData: {tagName: "qa2013.zelf.hold", type: "hold"}}, ...records];
  const capacity = referralCapacity(groupReferralRecords(duplicates), new Set(["qa2013.zelf"]), 10);
  assert.equal(capacity.countedFriends, 9);
  assert.equal(capacity.archivedFriends, 0);
  assert.equal(capacity.spotsRemaining, 1);
});
test("historical friends exceeding a smaller license cap do not produce negative availability", () => {
  const capacity = referralCapacity(new Map(), new Set(["a.zelf", "b.zelf", "c.zelf"]), 2);
  assert.equal(capacity.countedFriends, 2);
  assert.equal(capacity.archivedFriends, 3);
  assert.equal(capacity.spotsRemaining, 0);
});
