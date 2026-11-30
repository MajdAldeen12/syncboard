import { describe, expect, it } from "vitest";
import { parseTicketGrant } from "./index";

const GRANT = {
  ticket: "eyJhbGciOiJFZERTQSJ9.e30.c2ln",
  generation: 2,
  role: "editor",
  user: { id: "guest-1", name: "Quiet Otter", color: "#2563eb" },
};

describe("parseTicketGrant", () => {
  it("reads what the web app sends for joining a board", () => {
    expect(parseTicketGrant(GRANT)).toEqual(GRANT);
  });

  it("keeps nothing beyond the grant", () => {
    expect(parseTicketGrant({ ...GRANT, admin: true })).toEqual(GRANT);
  });

  it("normalises the person as presence does", () => {
    expect(
      parseTicketGrant({
        ...GRANT,
        user: { id: "guest-1", name: "  Quiet Otter ", color: "#2563EB" },
      })?.user,
    ).toEqual(GRANT.user);
  });

  const broken: [string, unknown][] = [
    ["nothing", null],
    ["a list", [GRANT]],
    ["no ticket", { ...GRANT, ticket: undefined }],
    ["an empty ticket", { ...GRANT, ticket: "" }],
    ["a generation of zero", { ...GRANT, generation: 0 }],
    ["a generation as text", { ...GRANT, generation: "2" }],
    ["an unknown role", { ...GRANT, role: "admin" }],
    ["no person", { ...GRANT, user: null }],
    [
      "a person with a bad colour",
      { ...GRANT, user: { ...GRANT.user, color: "red" } },
    ],
  ];
  for (const [label, value] of broken) {
    it(`refuses ${label}`, () => {
      expect(parseTicketGrant(value)).toBeNull();
    });
  }
});
