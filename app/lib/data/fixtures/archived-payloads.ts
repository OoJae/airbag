/**
 * Signed payloads (VAA + Borsh MerklePriceUpdate) of the two real archived Pyth prints the demo
 * proofs use, copied from spikes/oracles/fixtures/archived_payload.{btc,sol}_usd.json (recovered
 * from public mainnet transactions by the oracle spike; source signature and slot below). The
 * Verify page runs them through the WASM verifier: router signatures, quorum, emitter, Merkle path.
 * Public data, but publishing it still sits under the open Pyth redistribution question
 * (spikes/oracles/NOTES.md §5c).
 */
export interface ArchivedPayloadFixture {
  feed: string;
  sourceSignature: string;
  sourceSlot: number;
  vaaBase64: string;
  merkleBase64: string;
}

export const ARCHIVED_BTC: ArchivedPayloadFixture = {
  feed: "BTC/USD",
  sourceSignature: "t1LDvJFtWDV7g3RPscZH5BhXSabrdvuV6y4nUsshush3zFSfZ4LWLdisttbMqoLGQ838gz6VVqoE7eipXjBdXBK",
  sourceSlot: 471528491,
  vaaBase64: "AQAAAAEDAYr0eyGVuscD2A+7tSfcYOWRQaL/VOtuFfeTSP21g31geljMZ+yCEfNXXtZx7/t0NoRIizJX1cDQvFlxpi5roRwBAnovwOg6LLx2+7TLLK3iXsVRa0Y/e0r8VX/oteEsWFK5ShKYV4chgwSyk180pOz6pelkf4Dvmiinx0pYoNwGehwBBHCnT0GsljOiDUF+/Ej6y581VJXLUOunR7IKGLx2ee6/RsRrKkvu0OArL49Y673S0zS6l35C4lxsFxLP+f7C+x0Bav+NgAAAAAAAGlB5dGhuZXRQeXRobmV0UHl0aG5ldFB5dGhuZXRQeXRoAAAACFv3DgAAQVVXVgAAAAAIW/cOAAAAAACcIIj/5WMZn8yrNECQoTVXgntRJg==",
  merkleBase64: "VQAAAADmLfbItKhf4aZ9tE3BLeXbMw96xmty3GWK/t8PSkFbQwAABaGaY5iWAAAAAP+FBqr////4AAAAAGr/jYAAAAAAav+NfwAABaHH0JhQAAAAANUpHasMAAAAQhGLMrrYnh9BpKsGGWWKAMSkKBHRqS51SSd/XhoasuOQehgrgvyILK+P5BpI/7szTvtxTLhpW5Mkz4ENmv5yafvGV0VdEC2UIOZqG141XUWQyX9oQZQJMKYq2BHpGFFPzDF8M6o2jYTf+YYUxPUBMPTh+dcdZcfz5y4rJXzEwvi68K2LLmdEDzQdm6BgEcdt4VrRs6mbJNkKJd0nB+xsCYCZq8Pq7ondfewXU9JoNrGsXDXWPk0c2bmbV94b37/k9mf/9Ittn+OdtHrkASKg5D21WyC/Qs9PRjtlU+qC9OBFHOft/VJc34oXFKtNtVqQ",
};

export const ARCHIVED_SOL: ArchivedPayloadFixture = {
  feed: "SOL/USD",
  sourceSignature: "3SpPFHisM1VyWCZnR9gM9VKaq2SeGvTLXQnnvSZtDDf6noS2nNDPvoijs3ixtw7ToCHK3UTvPekw5WpeZeD72LEW",
  sourceSlot: 471526747,
  vaaBase64: "AQAAAAEDAX+2+19eOxn3fsgAB5CgN0ujPpted+CD42K5rPTfebTLfcAqZNVIQrbbZoTEpOlcQ4MWDnhQTjh/OghfZT2c6P4BAiJaKS8s8YwiqfscBfgzxYNH7d4N0lnXF04XTP+/yQYVKN5/4Z93RKEvXtuLI9ErJqqp7PR71NT6B1hUqCmF7tEBBJkf3r3Dy82cquMo8d3Kf9T7POvvlQ9mAeoGlsF7ULg1a9J4j3ZERsslVIU/NxtQYHhshbkoeEFukQWj+F8Cf5sAav+MDAAAAAAAGlB5dGhuZXRQeXRobmV0UHl0aG5ldFB5dGhuZXRQeXRoAAAACFv28PAAQVVXVgAAAAAIW/bw8AAAAAAWKsLKReCGxZuVccb5kB9RflN54g==",
  merkleBase64: "VQAAAADvDYtv2izrpB2hXUCV0do5Kg0vjtDGx7wPTPrIwoC1bQAAAAGzqWhnAAAAAAAfUK3////4AAAAAGr/jAwAAAAAav+MCwAAAAGy6k5eAAAAAAAv7nEMAAAAJ/qWGZLmD5FHK9zQYAycERJnfJd91phl2/ZZuO+2vi4IRnYqyrIdpjiQIfoJ32Cl2urorVIsNzclypWkYYze7aXLmZN0TbLHV9bizrxxUiELuT5Ax9jVo4aXCMm4CjkdzyuRVkz7eA+qYcri9R/ipTgLIuaqdvGbkNsJvvUKFaL+g5t8PqvKe6jbNhtXkZw9SXChE5r/rShh1txs4Z4NOE1EHuvTNOiJvd0EDXGv4zQMMHRWUJDikArTS5dLLRTRCXU13fQ6/4YnDimo9GwgCD+Ibs2/mOvevyHtNVRMwOiySvRXWF4zYtrONhYFJHcR",
};
