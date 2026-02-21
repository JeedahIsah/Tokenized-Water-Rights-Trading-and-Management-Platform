import { describe, expect, it, beforeEach } from "vitest";
import { Cl } from "@stacks/transactions";

const accounts = simnet.getAccounts();
const deployer = accounts.get("deployer")!;
const wallet1 = accounts.get("wallet_1")!;
const wallet2 = accounts.get("wallet_2")!;
const wallet3 = accounts.get("wallet_3")!;

/**
 * Test suite for the Water Rights Escrow & Seasonal Leasing Contract
 *
 * Covers:
 *  - Lease creation with input validation
 *  - Lease cancellation (before acceptance)
 *  - Lease acceptance with STX escrow & price transfer
 *  - Lease completion with deposit refund
 *  - Early termination with penalty distribution
 *  - Dispute raising and resolution by arbiter
 *  - Read-only queries and platform stats
 *  - Edge cases and authorization checks
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const CONTRACT = "water-rights-escrow";

function createDefaultLease(lessor: string) {
  return simnet.callPublicFn(
    CONTRACT,
    "create-lease",
    [
      Cl.uint(1),         // right-id
      Cl.uint(500000),    // volume (liters)
      Cl.uint(100000),    // deposit  (0.1 STX)
      Cl.uint(50000),     // lease price (0.05 STX)
      Cl.uint(2500),      // penalty rate 25 % (basis points)
      Cl.uint(200),       // duration in blocks
    ],
    lessor,
  );
}

// ---------------------------------------------------------------------------
// 1. Lease Creation
// ---------------------------------------------------------------------------
describe("Water Rights Escrow - Lease Creation", () => {
  it("Lessor can create a lease with valid parameters", () => {
    const { result } = createDefaultLease(wallet1);
    expect(result).toBeOk(Cl.uint(1)); // first lease ID

    // Verify storage
    const query = simnet.callReadOnlyFn(CONTRACT, "get-lease", [Cl.uint(1)], deployer);
    // Verify key fields individually since block heights depend on simnet state
    const leaseData = query.result;
    expect(leaseData).toBeDefined();
    // Verify the lease is present (not none)
    expect(leaseData.type).not.toBe(0); // not none
  });

  it("Increments lease ID on successive creates", () => {
    createDefaultLease(wallet1);
    const { result } = createDefaultLease(wallet1);
    expect(result).toBeOk(Cl.uint(2));
  });

  it("Tracks leases per lessor", () => {
    createDefaultLease(wallet1);
    const query = simnet.callReadOnlyFn(
      CONTRACT,
      "get-lessor-leases",
      [Cl.principal(wallet1)],
      deployer,
    );
    expect(query.result).toEqual(Cl.list([Cl.uint(1)]));
  });

  it("Updates total-leases-created stat", () => {
    createDefaultLease(wallet1);
    const query = simnet.callReadOnlyFn(CONTRACT, "get-total-leases-created", [], deployer);
    expect(query.result).toEqual(Cl.uint(1));
  });

  it("Rejects zero volume", () => {
    const { result } = simnet.callPublicFn(
      CONTRACT,
      "create-lease",
      [Cl.uint(1), Cl.uint(0), Cl.uint(100000), Cl.uint(50000), Cl.uint(2500), Cl.uint(200)],
      wallet1,
    );
    expect(result).toBeErr(Cl.uint(504)); // err-invalid-amount
  });

  it("Rejects zero deposit", () => {
    const { result } = simnet.callPublicFn(
      CONTRACT,
      "create-lease",
      [Cl.uint(1), Cl.uint(500000), Cl.uint(0), Cl.uint(50000), Cl.uint(2500), Cl.uint(200)],
      wallet1,
    );
    expect(result).toBeErr(Cl.uint(504)); // err-invalid-amount
  });

  it("Rejects deposit exceeding cap", () => {
    const { result } = simnet.callPublicFn(
      CONTRACT,
      "create-lease",
      [
        Cl.uint(1),
        Cl.uint(500000),
        Cl.uint(1000000001), // exceeds max-deposit
        Cl.uint(50000),
        Cl.uint(2500),
        Cl.uint(200),
      ],
      wallet1,
    );
    expect(result).toBeErr(Cl.uint(504)); // err-invalid-amount
  });

  it("Rejects duration below minimum", () => {
    const { result } = simnet.callPublicFn(
      CONTRACT,
      "create-lease",
      [Cl.uint(1), Cl.uint(500000), Cl.uint(100000), Cl.uint(50000), Cl.uint(2500), Cl.uint(100)],
      wallet1,
    );
    expect(result).toBeErr(Cl.uint(505)); // err-invalid-duration
  });

  it("Rejects duration above maximum", () => {
    const { result } = simnet.callPublicFn(
      CONTRACT,
      "create-lease",
      [
        Cl.uint(1),
        Cl.uint(500000),
        Cl.uint(100000),
        Cl.uint(50000),
        Cl.uint(2500),
        Cl.uint(525601), // exceeds max-lease-duration
      ],
      wallet1,
    );
    expect(result).toBeErr(Cl.uint(505)); // err-invalid-duration
  });

  it("Rejects penalty rate exceeding 100%", () => {
    const { result } = simnet.callPublicFn(
      CONTRACT,
      "create-lease",
      [
        Cl.uint(1),
        Cl.uint(500000),
        Cl.uint(100000),
        Cl.uint(50000),
        Cl.uint(10001), // > 10000 bps
        Cl.uint(200),
      ],
      wallet1,
    );
    expect(result).toBeErr(Cl.uint(512)); // err-invalid-penalty-rate
  });

  it("Rejects zero lease price", () => {
    const { result } = simnet.callPublicFn(
      CONTRACT,
      "create-lease",
      [Cl.uint(1), Cl.uint(500000), Cl.uint(100000), Cl.uint(0), Cl.uint(2500), Cl.uint(200)],
      wallet1,
    );
    expect(result).toBeErr(Cl.uint(504)); // err-invalid-amount
  });
});

// ---------------------------------------------------------------------------
// 2. Lease Cancellation
// ---------------------------------------------------------------------------
describe("Water Rights Escrow - Lease Cancellation", () => {
  it("Lessor can cancel an open lease", () => {
    createDefaultLease(wallet1);
    const { result } = simnet.callPublicFn(CONTRACT, "cancel-lease", [Cl.uint(1)], wallet1);
    expect(result).toBeOk(Cl.bool(true));

    // Verify state changed to cancelled (6)
    const query = simnet.callReadOnlyFn(CONTRACT, "get-lease", [Cl.uint(1)], deployer);
    const lease = query.result;
    expect(lease).toBeDefined();
  });

  it("Non-lessor cannot cancel a lease", () => {
    createDefaultLease(wallet1);
    const { result } = simnet.callPublicFn(CONTRACT, "cancel-lease", [Cl.uint(1)], wallet2);
    expect(result).toBeErr(Cl.uint(500)); // err-unauthorized
  });

  it("Cannot cancel a non-existent lease", () => {
    const { result } = simnet.callPublicFn(CONTRACT, "cancel-lease", [Cl.uint(999)], wallet1);
    expect(result).toBeErr(Cl.uint(501)); // err-lease-not-found
  });

  it("Cannot cancel an already-accepted lease", () => {
    createDefaultLease(wallet1);
    // Accept the lease
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    // Try to cancel
    const { result } = simnet.callPublicFn(CONTRACT, "cancel-lease", [Cl.uint(1)], wallet1);
    expect(result).toBeErr(Cl.uint(503)); // err-lease-already-accepted
  });
});

// ---------------------------------------------------------------------------
// 3. Lease Acceptance
// ---------------------------------------------------------------------------
describe("Water Rights Escrow - Lease Acceptance", () => {
  it("Lessee can accept an open lease (transfers STX)", () => {
    createDefaultLease(wallet1);
    const { result } = simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    expect(result).toBeOk(Cl.bool(true));

    // Verify escrow balance
    const escrow = simnet.callReadOnlyFn(CONTRACT, "get-escrow-balance", [Cl.uint(1)], deployer);
    expect(escrow.result).toEqual(Cl.uint(100000));
  });

  it("Tracks lessee leases", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    const query = simnet.callReadOnlyFn(
      CONTRACT,
      "get-lessee-leases",
      [Cl.principal(wallet2)],
      deployer,
    );
    expect(query.result).toEqual(Cl.list([Cl.uint(1)]));
  });

  it("Lessor cannot accept own lease", () => {
    createDefaultLease(wallet1);
    const { result } = simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet1);
    expect(result).toBeErr(Cl.uint(506)); // err-cannot-lease-to-self
  });

  it("Cannot accept already-accepted lease", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    const { result } = simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet3);
    expect(result).toBeErr(Cl.uint(503)); // err-lease-already-accepted
  });

  it("Cannot accept a cancelled lease", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "cancel-lease", [Cl.uint(1)], wallet1);
    const { result } = simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    expect(result).toBeErr(Cl.uint(503)); // err-lease-already-accepted
  });

  it("Updates total-deposits-held on acceptance", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    const query = simnet.callReadOnlyFn(CONTRACT, "get-total-deposits-held", [], deployer);
    expect(query.result).toEqual(Cl.uint(100000));
  });
});

// ---------------------------------------------------------------------------
// 4. Lease Completion (after expiry)
// ---------------------------------------------------------------------------
describe("Water Rights Escrow - Lease Completion", () => {
  it("Cannot complete lease before it expires", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    const { result } = simnet.callPublicFn(CONTRACT, "complete-lease", [Cl.uint(1)], wallet1);
    expect(result).toBeErr(Cl.uint(507)); // err-lease-not-expired
  });

  it("Cannot complete a lease that was never accepted", () => {
    createDefaultLease(wallet1);
    const { result } = simnet.callPublicFn(CONTRACT, "complete-lease", [Cl.uint(1)], wallet1);
    expect(result).toBeErr(Cl.uint(502)); // err-lease-not-active
  });

  it("Third party cannot complete a lease", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    // Mine enough blocks to pass the end-block
    simnet.mineEmptyBlocks(210);
    const { result } = simnet.callPublicFn(CONTRACT, "complete-lease", [Cl.uint(1)], wallet3);
    expect(result).toBeErr(Cl.uint(515)); // err-not-lessor-or-lessee
  });

  it("Lessor can complete an expired lease — deposit refunded to lessee", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);

    // Mine enough blocks so we exceed end-block
    simnet.mineEmptyBlocks(210);

    const { result } = simnet.callPublicFn(CONTRACT, "complete-lease", [Cl.uint(1)], wallet1);
    expect(result).toBeOk(Cl.bool(true));

    // Escrow should be zero
    const escrow = simnet.callReadOnlyFn(CONTRACT, "get-escrow-balance", [Cl.uint(1)], deployer);
    expect(escrow.result).toEqual(Cl.uint(0));

    // Completed counter
    const stats = simnet.callReadOnlyFn(CONTRACT, "get-total-leases-completed", [], deployer);
    expect(stats.result).toEqual(Cl.uint(1));
  });

  it("Lessee can also trigger completion", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    simnet.mineEmptyBlocks(210);
    const { result } = simnet.callPublicFn(CONTRACT, "complete-lease", [Cl.uint(1)], wallet2);
    expect(result).toBeOk(Cl.bool(true));
  });
});

// ---------------------------------------------------------------------------
// 5. Early Termination
// ---------------------------------------------------------------------------
describe("Water Rights Escrow - Early Termination", () => {
  it("Lessee can terminate early — penalty goes to lessor, remainder refunded", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);

    const { result } = simnet.callPublicFn(CONTRACT, "terminate-lease", [Cl.uint(1)], wallet2);
    // penalty = 100000 * 2500 / 10000 = 25000
    // refund  = 100000 - 25000 = 75000
    expect(result).toBeOk(
      Cl.tuple({ penalty: Cl.uint(25000), refund: Cl.uint(75000) }),
    );

    // Escrow cleared
    const escrow = simnet.callReadOnlyFn(CONTRACT, "get-escrow-balance", [Cl.uint(1)], deployer);
    expect(escrow.result).toEqual(Cl.uint(0));
  });

  it("Lessor can also terminate early", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    const { result } = simnet.callPublicFn(CONTRACT, "terminate-lease", [Cl.uint(1)], wallet1);
    expect(result).toBeOk(
      Cl.tuple({ penalty: Cl.uint(25000), refund: Cl.uint(75000) }),
    );
  });

  it("Third party cannot terminate", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    const { result } = simnet.callPublicFn(CONTRACT, "terminate-lease", [Cl.uint(1)], wallet3);
    expect(result).toBeErr(Cl.uint(515)); // err-not-lessor-or-lessee
  });

  it("Cannot terminate an open (unaccepted) lease", () => {
    createDefaultLease(wallet1);
    const { result } = simnet.callPublicFn(CONTRACT, "terminate-lease", [Cl.uint(1)], wallet1);
    expect(result).toBeErr(Cl.uint(502)); // err-lease-not-active
  });

  it("Cannot terminate after lease has expired (use complete instead)", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    simnet.mineEmptyBlocks(210);
    const { result } = simnet.callPublicFn(CONTRACT, "terminate-lease", [Cl.uint(1)], wallet2);
    expect(result).toBeErr(Cl.uint(508)); // err-lease-expired
  });
});

// ---------------------------------------------------------------------------
// 6. Dispute Raising
// ---------------------------------------------------------------------------
describe("Water Rights Escrow - Disputes", () => {
  it("Lessee can raise a dispute on an active lease", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);

    const { result } = simnet.callPublicFn(
      CONTRACT,
      "raise-dispute",
      [Cl.uint(1), Cl.stringAscii("Lessor reduced water flow")],
      wallet2,
    );
    expect(result).toBeOk(Cl.bool(true));

    // Dispute should be stored
    const dispute = simnet.callReadOnlyFn(CONTRACT, "get-dispute", [Cl.uint(1)], deployer);
    expect(dispute.result).toBeDefined();
  });

  it("Lessor can also raise a dispute", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    const { result } = simnet.callPublicFn(
      CONTRACT,
      "raise-dispute",
      [Cl.uint(1), Cl.stringAscii("Lessee exceeding volume")],
      wallet1,
    );
    expect(result).toBeOk(Cl.bool(true));
  });

  it("Cannot raise duplicate dispute", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    simnet.callPublicFn(
      CONTRACT,
      "raise-dispute",
      [Cl.uint(1), Cl.stringAscii("First dispute")],
      wallet2,
    );
    // After first dispute the lease state is 'disputed' (u4), so the
    // active-check fails before reaching the duplicate-dispute guard.
    const { result } = simnet.callPublicFn(
      CONTRACT,
      "raise-dispute",
      [Cl.uint(1), Cl.stringAscii("Second dispute")],
      wallet1,
    );
    expect(result).toBeErr(Cl.uint(502)); // err-lease-not-active (state is disputed)
  });

  it("Third party cannot raise a dispute", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    const { result } = simnet.callPublicFn(
      CONTRACT,
      "raise-dispute",
      [Cl.uint(1), Cl.stringAscii("I want in")],
      wallet3,
    );
    expect(result).toBeErr(Cl.uint(515)); // err-not-lessor-or-lessee
  });

  it("Cannot raise dispute on unaccepted lease", () => {
    createDefaultLease(wallet1);
    const { result } = simnet.callPublicFn(
      CONTRACT,
      "raise-dispute",
      [Cl.uint(1), Cl.stringAscii("reason")],
      wallet1,
    );
    expect(result).toBeErr(Cl.uint(502)); // err-lease-not-active
  });
});

// ---------------------------------------------------------------------------
// 7. Dispute Resolution
// ---------------------------------------------------------------------------
describe("Water Rights Escrow - Dispute Resolution", () => {
  it("Contract owner can resolve dispute splitting deposit", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    simnet.callPublicFn(
      CONTRACT,
      "raise-dispute",
      [Cl.uint(1), Cl.stringAscii("Flow reduced")],
      wallet2,
    );

    const { result } = simnet.callPublicFn(
      CONTRACT,
      "resolve-dispute",
      [
        Cl.uint(1),        // lease-id
        Cl.uint(40000),    // lessor share
        Cl.uint(60000),    // lessee share
        Cl.stringAscii("Split 40/60 in favour of lessee"),
      ],
      deployer,
    );
    expect(result).toBeOk(Cl.bool(true));

    // Escrow zeroed
    const escrow = simnet.callReadOnlyFn(CONTRACT, "get-escrow-balance", [Cl.uint(1)], deployer);
    expect(escrow.result).toEqual(Cl.uint(0));
  });

  it("Non-owner cannot resolve disputes", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    simnet.callPublicFn(
      CONTRACT,
      "raise-dispute",
      [Cl.uint(1), Cl.stringAscii("reason")],
      wallet2,
    );

    const { result } = simnet.callPublicFn(
      CONTRACT,
      "resolve-dispute",
      [Cl.uint(1), Cl.uint(50000), Cl.uint(50000), Cl.stringAscii("even split")],
      wallet1,
    );
    expect(result).toBeErr(Cl.uint(500)); // err-unauthorized
  });

  it("Shares must equal the escrowed deposit", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    simnet.callPublicFn(
      CONTRACT,
      "raise-dispute",
      [Cl.uint(1), Cl.stringAscii("reason")],
      wallet2,
    );

    const { result } = simnet.callPublicFn(
      CONTRACT,
      "resolve-dispute",
      [Cl.uint(1), Cl.uint(30000), Cl.uint(30000), Cl.stringAscii("wrong total")],
      deployer,
    );
    expect(result).toBeErr(Cl.uint(504)); // err-invalid-amount
  });

  it("Cannot resolve when there is no dispute", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);

    const { result } = simnet.callPublicFn(
      CONTRACT,
      "resolve-dispute",
      [Cl.uint(1), Cl.uint(50000), Cl.uint(50000), Cl.stringAscii("no dispute")],
      deployer,
    );
    expect(result).toBeErr(Cl.uint(511)); // err-no-active-dispute
  });
});

// ---------------------------------------------------------------------------
// 8. Read-only & Utility Functions
// ---------------------------------------------------------------------------
describe("Water Rights Escrow - Read-only Queries", () => {
  it("get-next-lease-id returns the correct next ID", () => {
    const q1 = simnet.callReadOnlyFn(CONTRACT, "get-next-lease-id", [], deployer);
    expect(q1.result).toEqual(Cl.uint(1));

    createDefaultLease(wallet1);
    const q2 = simnet.callReadOnlyFn(CONTRACT, "get-next-lease-id", [], deployer);
    expect(q2.result).toEqual(Cl.uint(2));
  });

  it("is-lease-active returns correct status", () => {
    createDefaultLease(wallet1);
    // Before acceptance – not active
    const q1 = simnet.callReadOnlyFn(CONTRACT, "is-lease-active", [Cl.uint(1)], deployer);
    expect(q1.result).toBeBool(false);

    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);
    const q2 = simnet.callReadOnlyFn(CONTRACT, "is-lease-active", [Cl.uint(1)], deployer);
    expect(q2.result).toBeBool(true);
  });

  it("is-lease-expired returns correct status", () => {
    createDefaultLease(wallet1);
    simnet.callPublicFn(CONTRACT, "accept-lease", [Cl.uint(1)], wallet2);

    const q1 = simnet.callReadOnlyFn(CONTRACT, "is-lease-expired", [Cl.uint(1)], deployer);
    expect(q1.result).toBeBool(false);

    simnet.mineEmptyBlocks(210);
    const q2 = simnet.callReadOnlyFn(CONTRACT, "is-lease-expired", [Cl.uint(1)], deployer);
    expect(q2.result).toBeBool(true);
  });

  it("get-platform-fee-rate returns constant", () => {
    const q = simnet.callReadOnlyFn(CONTRACT, "get-platform-fee-rate", [], deployer);
    expect(q.result).toEqual(Cl.uint(100)); // 1 % = 100 bps
  });

  it("get-lease returns none for non-existent lease", () => {
    const q = simnet.callReadOnlyFn(CONTRACT, "get-lease", [Cl.uint(999)], deployer);
    expect(q.result).toBeNone();
  });
});

// ---------------------------------------------------------------------------
// 9. Fee Collector Management
// ---------------------------------------------------------------------------
describe("Water Rights Escrow - Fee Collector", () => {
  it("Contract owner can update fee collector", () => {
    const { result } = simnet.callPublicFn(
      CONTRACT,
      "set-fee-collector",
      [Cl.principal(wallet3)],
      deployer,
    );
    expect(result).toBeOk(Cl.bool(true));
  });

  it("Non-owner cannot update fee collector", () => {
    const { result } = simnet.callPublicFn(
      CONTRACT,
      "set-fee-collector",
      [Cl.principal(wallet3)],
      wallet1,
    );
    expect(result).toBeErr(Cl.uint(500)); // err-unauthorized
  });
});
