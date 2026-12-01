const { referralFromPublicData, referralPinKeyvalues } = require("../../Repositories/Tags/modules/referral-reward.util");

describe("referral pin keyvalues (#706)", () => {
    test("returns nothing without a referrer", () => {
        expect(referralFromPublicData({})).toBeNull();
        expect(referralFromPublicData(undefined)).toBeNull();
        expect(referralPinKeyvalues({ tagName: "qa94.zelf" })).toEqual({});
    });

    test("prefers the expanded referralTagName and keeps the Solana address", () => {
        const keys = referralPinKeyvalues({ referralTagName: "qa99.zelf", referralSolanaAddress: "Sol1", domain: "zelf" });
        expect(keys.referralTagName).toBe("qa99.zelf");
        expect(JSON.parse(keys.referral)).toEqual({ tagName: "qa99.zelf", solanaAddress: "Sol1" });
    });

    test("reads the referral JSON, as an object or a string", () => {
        expect(referralFromPublicData({ referral: { tagName: "qa99.zelf", solanaAddress: "S" } })).toEqual({
            tagName: "qa99.zelf",
            solanaAddress: "S",
        });
        expect(referralFromPublicData({ referral: '{"tagName":"qa99.zelf"}' })).toEqual({ tagName: "qa99.zelf", solanaAddress: "" });
    });

    test("falls back to extraParams, as an object or a string", () => {
        expect(referralFromPublicData({ extraParams: { referralTagName: "qa99.zelf", referralSolanaAddress: "S" } })).toEqual({
            tagName: "qa99.zelf",
            solanaAddress: "S",
        });
        expect(referralFromPublicData({ extraParams: '{"referralTagName":"qa99.zelf"}' }).tagName).toBe("qa99.zelf");
    });

    test("ignores malformed JSON instead of throwing", () => {
        expect(referralFromPublicData({ referral: "{not json", extraParams: "nope" })).toBeNull();
    });

    test("qualifies a bare name with the record domain and lowercases it", () => {
        expect(referralFromPublicData({ referralTagName: "QA99", domain: "zelf" }).tagName).toBe("qa99.zelf");
    });
});
