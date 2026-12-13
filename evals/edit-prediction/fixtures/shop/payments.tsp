/* shop/payments.tsp: namespace shop.payments */
namespace .payments;

type ChargeError = error.Declined | error.Expired | error.Locked;

@json(tag = "type")
enum Method {
    Card(last4: str, token: str)
    Bank(routing: str, account: str)
    Wallet(provider: WalletProvider, id: str)
}

/** The wallets taken. */
enum WalletProvider { Apple, Google }

record Charge(order: OrderId, amount: Cents, method: Method, at: instant);

/** Charges an order; its hold is released if anything fails. */
async function pay(order: OrderId, method: Method): !Receipt {
    let lock = try await Orders.lock(order);
    defer lock.release();
    let o = try await Orders[order];
    if (o.paid) return Err(`order ${order} is already paid`);
    let hold = try await Holds.place(o.total);
    errdefer Holds.release(hold);
    let charge = try await charge(method, o.total);
    Receipt(order, charge.id, o.total)
}

async function charge(method: Method, total: Cents): ChargeError!Charge {
    switch method {
        Method.Card(let last4, let token) =>
            try await cards.charge(token, total),
        Method.Bank(let routing, let account) =>
            try await ach.debit(routing, account, total),
        Method.Wallet(.Google, let id) =>
            try await googlePay.charge(id, total),
        Method.Wallet(.Apple, let id) =>
            try await applePay.charge(id, total),
    }
}

function refundable(charge: Charge, now: instant): bool {
    let age = now - charge.at;
    age < 30.days && charge.amount > 0
}
