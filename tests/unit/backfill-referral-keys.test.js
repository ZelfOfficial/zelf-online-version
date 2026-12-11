const { planPin, groupByFriend, friendName, referrerName } = require("../../scripts/backfill-referral-keys");

const referrer = { tagName: "qa99.zelf", domain: "zelf", solanaAddress: "Sol1" };
const pin = { tagName: "qa94.zelf", domain: "zelf", type: "mainnet", extraParams: "{}" };

describe("backfill-referral-keys (#706)", () => {
    test("adds both keys to a pin that lost them", () => {
        const { add } = planPin(pin, referrer);
        expect(add.referralTagName).toBe("qa99.zelf");
        expect(JSON.parse(add.referral)).toEqual({ tagName: "qa99.zelf", solanaAddress: "Sol1" });
    });

    test("is additive: adds only the missing key when one is present", () => {
        const { add } = planPin({ ...pin, referralTagName: "qa99.zelf" }, referrer);
        expect(Object.keys(add)).toEqual(["referral"]);
    });

    test("does nothing when the pin already has the same referrer", () => {
        expect(planPin({ ...pin, referralTagName: "qa99.zelf", referral: '{"tagName":"qa99.zelf"}' }, referrer)).toMatchObject({ ok: true });
    });

    test("skips a pin that has a different referralTagName", () => {
        expect(planPin({ ...pin, referralTagName: "qa100.zelf" }, referrer).skip).toMatch(/different referrer/);
    });

    test("skips a pin whose referral JSON names a different referrer, or is not JSON", () => {
        expect(planPin({ ...pin, referral: '{"tagName":"other.zelf"}' }, referrer).skip).toMatch(/different referrer/);
        expect(planPin({ ...pin, referral: "{nope" }, referrer).skip).toMatch(/not valid JSON/);
    });

    test("skips a pin that would pass 10 keyvalues", () => {
        const full = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, "v"]));
        expect(planPin(full, referrer).skip).toMatch(/10 keyvalues/);
    });

    test("never plans a removal or a change to an existing key", () => {
        const { add } = planPin(pin, referrer);
        for (const key of Object.keys(add)) expect(pin).not.toHaveProperty(key);
    });

    test("groups rewards per friend and qualifies bare names", () => {
        const friends = groupByFriend([
            { tagName: "qa94", domain: "zelf", referralTagName: "qa99.zelf", referralDomain: "zelf" },
            { tagName: "qa94.zelf", domain: "zelf", referralTagName: "qa99.zelf", referralDomain: "zelf" },
            { tagName: "qa7.zelf", domain: "zelf", referralTagName: "qa1.zelf", referralDomain: "zelf" },
            { tagName: "qa7.zelf", domain: "zelf", referralTagName: "qa2.zelf", referralDomain: "zelf" },
        ]);
        expect(friends.map((f) => f.name).sort()).toEqual(["qa7.zelf", "qa94.zelf"]);
        expect(friends.find((f) => f.name === "qa94.zelf").referrers.size).toBe(1);
        expect(friends.find((f) => f.name === "qa7.zelf").referrers.size).toBe(2);
        expect(friendName({ tagName: "QA94" })).toBe("qa94.zelf");
        expect(referrerName({ referralTagName: "QA99", referralDomain: "zelf" })).toBe("qa99.zelf");
    });
});
