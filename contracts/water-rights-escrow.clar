;; Title: Water Rights Escrow & Seasonal Leasing Contract
;; Description: Enables temporary leasing of water rights with STX escrow deposits,
;;              automatic expiration, early termination penalties, and dispute resolution.
;; Version: 1.0.0
;; Author: Water Rights Platform Team
;; License: MIT

;; Water rights holders often have unused allocation during certain seasons.
;; This contract allows them to lease those rights temporarily to other participants,
;; secured by an STX escrow deposit. On successful completion the deposit is refunded
;; to the lessee; on violation or early termination a configurable penalty is retained
;; by the lessor.

;; ===== CONSTANTS =====

;; Contract owner (deployer) - acts as arbiter for disputes
(define-constant contract-owner tx-sender)

;; Error codes
(define-constant err-unauthorized (err u500))
(define-constant err-lease-not-found (err u501))
(define-constant err-lease-not-active (err u502))
(define-constant err-lease-already-accepted (err u503))
(define-constant err-invalid-amount (err u504))
(define-constant err-invalid-duration (err u505))
(define-constant err-cannot-lease-to-self (err u506))
(define-constant err-lease-not-expired (err u507))
(define-constant err-lease-expired (err u508))
(define-constant err-insufficient-deposit (err u509))
(define-constant err-dispute-already-open (err u510))
(define-constant err-no-active-dispute (err u511))
(define-constant err-invalid-penalty-rate (err u512))
(define-constant err-transfer-failed (err u513))
(define-constant err-already-completed (err u514))
(define-constant err-not-lessor-or-lessee (err u515))

;; Lease parameters
(define-constant min-lease-duration u144)      ;; ~1 day  in blocks (10-min blocks)
(define-constant max-lease-duration u525600)   ;; ~1 year in blocks
(define-constant max-deposit u1000000000)      ;; 1 000 STX cap on escrow deposits
(define-constant max-penalty-rate u10000)      ;; basis-points cap (100 %)
(define-constant platform-fee-rate u100)       ;; 1 % platform fee in basis points

;; Lease states
(define-constant state-open u0)       ;; Awaiting lessee
(define-constant state-active u1)     ;; Accepted & in progress
(define-constant state-completed u2)  ;; Successfully completed
(define-constant state-terminated u3) ;; Early termination
(define-constant state-disputed u4)   ;; Under dispute
(define-constant state-resolved u5)   ;; Dispute resolved
(define-constant state-cancelled u6)  ;; Cancelled before acceptance

;; ===== DATA STRUCTURES =====

;; Auto-incrementing lease ID
(define-data-var next-lease-id uint u1)

;; Platform fee collector
(define-data-var fee-collector principal contract-owner)

;; Main lease records
(define-map leases uint {
  lessor: principal,            ;; Owner offering the water right
  lessee: (optional principal), ;; Accepted lessee (none until accepted)
  right-id: uint,              ;; Reference to water-rights-registry right
  volume: uint,                ;; Leased volume in liters
  deposit-amount: uint,        ;; STX escrow deposit required
  lease-price: uint,           ;; STX price lessee pays to lessor upfront
  penalty-rate: uint,          ;; Early-termination penalty in basis points
  start-block: uint,           ;; Block height when lease becomes effective
  end-block: uint,             ;; Block height when lease expires
  state: uint,                 ;; Current lease state
  created-at: uint,            ;; Block when lease was listed
  accepted-at: (optional uint),
  completed-at: (optional uint)
})

;; Escrow balances held per lease
(define-map escrow-balances uint uint)

;; Disputes
(define-map disputes uint {
  lease-id: uint,
  raised-by: principal,
  reason: (string-ascii 200),
  raised-at: uint,
  resolved: bool,
  resolution: (optional (string-ascii 200)),
  deposit-to-lessor: (optional uint),
  deposit-to-lessee: (optional uint)
})

;; Track leases per lessor and lessee
(define-map lessor-leases principal (list 50 uint))
(define-map lessee-leases principal (list 50 uint))

;; Platform statistics
(define-data-var total-leases-created uint u0)
(define-data-var total-leases-completed uint u0)
(define-data-var total-deposits-held uint u0)

;; ===== PRIVATE FUNCTIONS =====

;; Validate positive, capped amount
(define-private (is-valid-deposit (amount uint))
  (and (> amount u0) (<= amount max-deposit))
)

;; Validate lease duration
(define-private (is-valid-duration (duration uint))
  (and (>= duration min-lease-duration) (<= duration max-lease-duration))
)

;; Validate penalty rate
(define-private (is-valid-penalty-rate (rate uint))
  (<= rate max-penalty-rate)
)

;; Calculate penalty from deposit
(define-private (calculate-penalty (deposit uint) (rate uint))
  (/ (* deposit rate) u10000)
)

;; Calculate platform fee
(define-private (calculate-platform-fee (amount uint))
  (/ (* amount platform-fee-rate) u10000)
)

;; Add lease to lessor's list
(define-private (add-lease-to-lessor (lessor principal) (lease-id uint))
  (let ((current (default-to (list) (map-get? lessor-leases lessor))))
    (map-set lessor-leases lessor
      (unwrap! (as-max-len? (append current lease-id) u50) false))
  )
)

;; Add lease to lessee's list
(define-private (add-lease-to-lessee (lessee principal) (lease-id uint))
  (let ((current (default-to (list) (map-get? lessee-leases lessee))))
    (map-set lessee-leases lessee
      (unwrap! (as-max-len? (append current lease-id) u50) false))
  )
)

;; ===== READ-ONLY FUNCTIONS =====

;; Get full lease details
(define-read-only (get-lease (lease-id uint))
  (map-get? leases lease-id)
)

;; Get escrow balance for a lease
(define-read-only (get-escrow-balance (lease-id uint))
  (default-to u0 (map-get? escrow-balances lease-id))
)

;; Get dispute for a lease
(define-read-only (get-dispute (lease-id uint))
  (map-get? disputes lease-id)
)

;; Get leases created by a lessor
(define-read-only (get-lessor-leases (lessor principal))
  (default-to (list) (map-get? lessor-leases lessor))
)

;; Get leases accepted by a lessee
(define-read-only (get-lessee-leases (lessee principal))
  (default-to (list) (map-get? lessee-leases lessee))
)

;; Get next lease ID
(define-read-only (get-next-lease-id)
  (var-get next-lease-id)
)

;; Check whether a lease is currently active (accepted & not expired)
(define-read-only (is-lease-active (lease-id uint))
  (match (map-get? leases lease-id)
    lease (and
      (is-eq (get state lease) state-active)
      (<= stacks-block-height (get end-block lease))
    )
    false
  )
)

;; Check whether a lease has expired
(define-read-only (is-lease-expired (lease-id uint))
  (match (map-get? leases lease-id)
    lease (> stacks-block-height (get end-block lease))
    false
  )
)

;; Platform stats
(define-read-only (get-total-leases-created)
  (var-get total-leases-created)
)

(define-read-only (get-total-leases-completed)
  (var-get total-leases-completed)
)

(define-read-only (get-total-deposits-held)
  (var-get total-deposits-held)
)

;; Get platform fee rate
(define-read-only (get-platform-fee-rate)
  platform-fee-rate
)

;; ===== PUBLIC FUNCTIONS =====

;; ---------- create-lease ----------
;; Lessor lists a water right for seasonal leasing.
;; No STX moves at this point - the lease is simply advertised.
(define-public (create-lease
    (right-id uint)
    (volume uint)
    (deposit-amount uint)
    (lease-price uint)
    (penalty-rate uint)
    (duration uint))
  (let (
    (lease-id (var-get next-lease-id))
    (start-block (+ stacks-block-height u1))
    (end-block   (+ stacks-block-height duration))
  )
    (begin
      ;; Validate inputs
      (asserts! (> volume u0) err-invalid-amount)
      (asserts! (is-valid-deposit deposit-amount) err-invalid-amount)
      (asserts! (> lease-price u0) err-invalid-amount)
      (asserts! (is-valid-penalty-rate penalty-rate) err-invalid-penalty-rate)
      (asserts! (is-valid-duration duration) err-invalid-duration)

      ;; Store the lease
      (map-set leases lease-id {
        lessor: contract-caller,
        lessee: none,
        right-id: right-id,
        volume: volume,
        deposit-amount: deposit-amount,
        lease-price: lease-price,
        penalty-rate: penalty-rate,
        start-block: start-block,
        end-block: end-block,
        state: state-open,
        created-at: stacks-block-height,
        accepted-at: none,
        completed-at: none
      })

      ;; Track
      (add-lease-to-lessor contract-caller lease-id)
      (var-set next-lease-id (+ lease-id u1))
      (var-set total-leases-created (+ (var-get total-leases-created) u1))

      ;; Log
      (print {
        event: "lease-created",
        lease-id: lease-id,
        lessor: contract-caller,
        right-id: right-id,
        volume: volume,
        deposit-amount: deposit-amount,
        lease-price: lease-price,
        penalty-rate: penalty-rate,
        end-block: end-block,
        block-height: stacks-block-height
      })

      (ok lease-id)
    )
  )
)

;; ---------- cancel-lease ----------
;; Lessor cancels an open (un-accepted) lease.
(define-public (cancel-lease (lease-id uint))
  (let ((lease (unwrap! (map-get? leases lease-id) err-lease-not-found)))
    (begin
      (asserts! (is-eq contract-caller (get lessor lease)) err-unauthorized)
      (asserts! (is-eq (get state lease) state-open) err-lease-already-accepted)

      (map-set leases lease-id (merge lease { state: state-cancelled }))

      (print {
        event: "lease-cancelled",
        lease-id: lease-id,
        lessor: contract-caller,
        block-height: stacks-block-height
      })

      (ok true)
    )
  )
)

;; ---------- accept-lease ----------
;; Lessee accepts the lease by sending the deposit + lease price in STX.
;; Deposit goes into escrow; lease price goes to lessor (minus platform fee).
(define-public (accept-lease (lease-id uint))
  (let (
    (lease (unwrap! (map-get? leases lease-id) err-lease-not-found))
    (deposit   (get deposit-amount lease))
    (price     (get lease-price lease))
    (fee       (calculate-platform-fee price))
    (lessor-payout (- price fee))
  )
    (begin
      ;; Must be open
      (asserts! (is-eq (get state lease) state-open) err-lease-already-accepted)
      ;; Cannot lease to self
      (asserts! (not (is-eq contract-caller (get lessor lease))) err-cannot-lease-to-self)
      ;; Lease must not be past its end-block already
      (asserts! (<= stacks-block-height (get end-block lease)) err-lease-expired)

      ;; Transfer deposit into this contract (escrow)
      (try! (stx-transfer? deposit contract-caller (as-contract tx-sender)))
      ;; Pay lease price to lessor (minus platform fee)
      (try! (stx-transfer? lessor-payout contract-caller (get lessor lease)))
      ;; Pay platform fee
      (if (> fee u0)
        (try! (stx-transfer? fee contract-caller (var-get fee-collector)))
        true
      )

      ;; Record escrow balance
      (map-set escrow-balances lease-id deposit)
      (var-set total-deposits-held (+ (var-get total-deposits-held) deposit))

      ;; Update lease
      (map-set leases lease-id (merge lease {
        lessee: (some contract-caller),
        state: state-active,
        accepted-at: (some stacks-block-height)
      }))

      ;; Track lessee
      (add-lease-to-lessee contract-caller lease-id)

      (print {
        event: "lease-accepted",
        lease-id: lease-id,
        lessee: contract-caller,
        deposit: deposit,
        lease-price: price,
        platform-fee: fee,
        block-height: stacks-block-height
      })

      (ok true)
    )
  )
)

;; ---------- complete-lease ----------
;; Called after the lease period ends to return the full deposit to the lessee.
;; Either the lessor or lessee may trigger completion.
(define-public (complete-lease (lease-id uint))
  (let (
    (lease   (unwrap! (map-get? leases lease-id) err-lease-not-found))
    (deposit (get-escrow-balance lease-id))
    (lessee  (unwrap! (get lessee lease) err-lease-not-active))
  )
    (begin
      ;; Must be active
      (asserts! (is-eq (get state lease) state-active) err-lease-not-active)
      ;; Lease period must have ended
      (asserts! (> stacks-block-height (get end-block lease)) err-lease-not-expired)
      ;; Caller must be lessor or lessee
      (asserts! (or
        (is-eq contract-caller (get lessor lease))
        (is-eq contract-caller lessee)
      ) err-not-lessor-or-lessee)

      ;; Refund full deposit to lessee
      (if (> deposit u0)
        (begin
          (try! (as-contract (stx-transfer? deposit tx-sender lessee)))
          (map-set escrow-balances lease-id u0)
          (var-set total-deposits-held (- (var-get total-deposits-held) deposit))
        )
        true
      )

      ;; Mark completed
      (map-set leases lease-id (merge lease {
        state: state-completed,
        completed-at: (some stacks-block-height)
      }))
      (var-set total-leases-completed (+ (var-get total-leases-completed) u1))

      (print {
        event: "lease-completed",
        lease-id: lease-id,
        lessee: lessee,
        deposit-refunded: deposit,
        block-height: stacks-block-height
      })

      (ok true)
    )
  )
)

;; ---------- terminate-lease ----------
;; Either party may terminate early. The penalty portion of the deposit goes to
;; the lessor; the remainder is refunded to the lessee.
(define-public (terminate-lease (lease-id uint))
  (let (
    (lease   (unwrap! (map-get? leases lease-id) err-lease-not-found))
    (deposit (get-escrow-balance lease-id))
    (lessee  (unwrap! (get lessee lease) err-lease-not-active))
    (penalty (calculate-penalty deposit (get penalty-rate lease)))
    (refund  (- deposit penalty))
  )
    (begin
      ;; Must be active
      (asserts! (is-eq (get state lease) state-active) err-lease-not-active)
      ;; Must not have expired (use complete-lease instead)
      (asserts! (<= stacks-block-height (get end-block lease)) err-lease-expired)
      ;; Only lessor or lessee
      (asserts! (or
        (is-eq contract-caller (get lessor lease))
        (is-eq contract-caller lessee)
      ) err-not-lessor-or-lessee)

      ;; Pay penalty to lessor
      (if (> penalty u0)
        (try! (as-contract (stx-transfer? penalty tx-sender (get lessor lease))))
        true
      )
      ;; Refund remainder to lessee
      (if (> refund u0)
        (try! (as-contract (stx-transfer? refund tx-sender lessee)))
        true
      )

      ;; Clear escrow
      (map-set escrow-balances lease-id u0)
      (var-set total-deposits-held (- (var-get total-deposits-held) deposit))

      ;; Mark terminated
      (map-set leases lease-id (merge lease {
        state: state-terminated,
        completed-at: (some stacks-block-height)
      }))

      (print {
        event: "lease-terminated",
        lease-id: lease-id,
        terminated-by: contract-caller,
        penalty-to-lessor: penalty,
        refund-to-lessee: refund,
        block-height: stacks-block-height
      })

      (ok { penalty: penalty, refund: refund })
    )
  )
)

;; ---------- raise-dispute ----------
;; Either party on an active lease can raise a dispute, freezing the escrow
;; until the contract owner resolves it.
(define-public (raise-dispute (lease-id uint) (reason (string-ascii 200)))
  (let (
    (lease  (unwrap! (map-get? leases lease-id) err-lease-not-found))
    (lessee (unwrap! (get lessee lease) err-lease-not-active))
  )
    (begin
      ;; Lease must be active
      (asserts! (is-eq (get state lease) state-active) err-lease-not-active)
      ;; Only lessor or lessee
      (asserts! (or
        (is-eq contract-caller (get lessor lease))
        (is-eq contract-caller lessee)
      ) err-not-lessor-or-lessee)
      ;; No existing dispute
      (asserts! (is-none (map-get? disputes lease-id)) err-dispute-already-open)

      ;; Record dispute
      (map-set disputes lease-id {
        lease-id: lease-id,
        raised-by: contract-caller,
        reason: reason,
        raised-at: stacks-block-height,
        resolved: false,
        resolution: none,
        deposit-to-lessor: none,
        deposit-to-lessee: none
      })

      ;; Move lease to disputed state
      (map-set leases lease-id (merge lease { state: state-disputed }))

      (print {
        event: "dispute-raised",
        lease-id: lease-id,
        raised-by: contract-caller,
        reason: reason,
        block-height: stacks-block-height
      })

      (ok true)
    )
  )
)

;; ---------- resolve-dispute ----------
;; Contract owner splits the escrowed deposit between lessor and lessee.
(define-public (resolve-dispute
    (lease-id uint)
    (lessor-share uint)
    (lessee-share uint)
    (resolution (string-ascii 200)))
  (let (
    (lease   (unwrap! (map-get? leases lease-id) err-lease-not-found))
    (dispute (unwrap! (map-get? disputes lease-id) err-no-active-dispute))
    (deposit (get-escrow-balance lease-id))
    (lessee  (unwrap! (get lessee lease) err-lease-not-active))
  )
    (begin
      ;; Only contract owner (arbiter)
      (asserts! (is-eq contract-caller contract-owner) err-unauthorized)
      ;; Must be disputed
      (asserts! (is-eq (get state lease) state-disputed) err-no-active-dispute)
      ;; Shares must equal deposit
      (asserts! (is-eq (+ lessor-share lessee-share) deposit) err-invalid-amount)

      ;; Distribute
      (if (> lessor-share u0)
        (try! (as-contract (stx-transfer? lessor-share tx-sender (get lessor lease))))
        true
      )
      (if (> lessee-share u0)
        (try! (as-contract (stx-transfer? lessee-share tx-sender lessee)))
        true
      )

      ;; Clear escrow
      (map-set escrow-balances lease-id u0)
      (var-set total-deposits-held (- (var-get total-deposits-held) deposit))

      ;; Update dispute record
      (map-set disputes lease-id (merge dispute {
        resolved: true,
        resolution: (some resolution),
        deposit-to-lessor: (some lessor-share),
        deposit-to-lessee: (some lessee-share)
      }))

      ;; Mark lease resolved
      (map-set leases lease-id (merge lease {
        state: state-resolved,
        completed-at: (some stacks-block-height)
      }))

      (print {
        event: "dispute-resolved",
        lease-id: lease-id,
        lessor-share: lessor-share,
        lessee-share: lessee-share,
        resolution: resolution,
        block-height: stacks-block-height
      })

      (ok true)
    )
  )
)

;; ---------- set-fee-collector ----------
;; Update the platform fee collector address.
(define-public (set-fee-collector (new-collector principal))
  (begin
    (asserts! (is-eq contract-caller contract-owner) err-unauthorized)
    (var-set fee-collector new-collector)
    (print {
      event: "fee-collector-updated",
      new-collector: new-collector,
      changed-by: contract-caller,
      block-height: stacks-block-height
    })
    (ok true)
  )
)
