/* shop/menu.tsp: namespace shop.menu */
namespace .menu;

enum Size: int { Small = 8, Medium = 12, Large = 16 }

record Drink(id: DrinkId, name: str, price: Cents, sizes: set[Size]);

newtype DrinkId = str;

record Extra(name: str, price: Cents);

record Menu {
    drinks: dict[DrinkId, Drink];
    extras: list[Extra];
    open: bool;
}

/** What one drink costs at a size, with its extras. */
function price(drink: Drink, size: Size, extras: list[Extra]): Cents {
    let base = drink.price * size.value // 8;
    let added = extras |> map(extra => extra.price) |> sum;
    base + added
}

function find(menu: Menu, id: DrinkId): ?Drink => menu.drinks.get(id);

function label(drink: Drink, size: Size): str {
    let word = switch size {
        .Small => "small",
        .Medium => "medium",
        .Large => "large",
    };
    `${word} ${drink.name}`
}

function cheapest(menu: Menu): ?Drink {
    menu.drinks.values() |> sortBy(drink => drink.price) |> first
}

function available(menu: Menu, id: DrinkId, size: Size): bool {
    if (!menu.open) return false;
    let drink = find(menu, id) orelse return false;
    size in drink.sizes
}
