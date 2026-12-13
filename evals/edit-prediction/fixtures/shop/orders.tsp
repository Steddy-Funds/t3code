/* shop/orders.tsp: namespace shop.orders */
namespace .orders;

newtype OrderId = uuid;
newtype Cents = int;

record Line(sku: Sku, qty: u16, price: Cents);

record Order {
    id: OrderId;
    customer: CustomerId;
    lines: list[Line];
    placed: instant;
    paid: bool;
}

type OrderError = error.Empty | error.TooLarge | error.UnknownSku;

/** What one order costs before tax: each line's price times its quantity. */
function subtotal(order: Order): Cents {
    order.lines |> map(line => line.price * line.qty) |> sum
}

function validate(order: Order, catalog: Catalog): OrderError!Order {
    if (len(order.lines) == 0) return error.Empty;
    if (len(order.lines) > 100) return error.TooLarge;
    for line in order.lines {
        let item = catalog.get(line.sku) orelse return error.UnknownSku;
        if (item.retired) return error.UnknownSku;
    }
    order
}

function withLine(order: Order, line: Line): Order {
    order with { lines = [*order.lines, line] }
}

function largest(orders: list[Order]): ?Order {
    orders |> sortBy(order => subtotal(order)) |> last
}

flow place(request: PlaceRequest): !Receipt {
    order   = request |> parseOrder;
    checked = (order, catalog) |> validate;
    receipt = (checked.id, request.method) |> pay;
    receipt
}
