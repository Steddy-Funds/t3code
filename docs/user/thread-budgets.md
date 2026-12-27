# Thread budgets

Give a thread a due date, an amount to spend, or both. The budget covers the thread and every agent under it, also on linked machines.

## Set one

Say it in your message: "be done by one", "spend $600 on this", "burn tokens until 6am, not after". The agent sets it. If it worked the numbers out itself, it asks you first.

- **An amount** stops the work at 25% over. You can [change that](#change-when-you-hear-and-when-it-stops).
- **A due date with an amount** doesn't stop anything. The thread goes on and shows how late it is.
- **A due date alone** stops the thread on time, with every agent under it.
- **A hard budget** stops at the amount itself, and at the due date. Ask for it: "a hard cap of $250".

Amounts are estimates at API prices, not what your subscription bills. See [Usage and limits](./usage.md).

## See and change it

Open the thread details, or tap the model below the message in the mobile app. They show when the thread is due, what it spent, and how much is left. The striped end of the bar is what it may still spend past the amount before it stops. A hard budget has none.

- **Change it**: Click the date or the amount, type, and press `Enter`. Times such as `8pm`, `tomorrow 9:00` and `3 hours` work. The agent is told.
- **Take it off**: Clear the field and press `Enter`.
- **In the mobile app**: Tap the date or the amount to change it. To take it off, choose **No due date** or leave the amount empty.
- **By agent**: Shown once the thread has agents or app calls. Open it to see each agent's due date and cost. App calls are model calls your own apps made while the agents tested them.
- **A `+` after the amount**: Part of the cost isn't counted, because a machine didn't answer or a model has no price. Hover the amount to see which. You can [set a price](./usage.md#custom-model-prices-and-filtering).

To hide the budget, turn off **Due date and budget** in **Settings → Appearance → Thread details**.

## In the thread list

From 90% on, a thread shows what is left, such as `$48 left` or `18m left`, then how far over or late it is. While the thread runs, the same mark is at the top of the chat, or in a row above the composer in a narrow window. Click it to open the thread details.

For a top-level thread, **Mail** tells you when work runs over budget, runs late or stops. A stop replaces the earlier alert, and you can choose **Let it go on** right in the mail.

## When a thread stops

The thread shows **Out of budget** or **Past due**, and a line in the chat says why. Its agents stop with it, and their chats link the thread that ran out.

- **Go on**: Choose **Let it go on** above the composer, or say how much more it gets. Raising the amount or the date does the same.
- **Just ask something**: Your message still gets an answer. The rest stays stopped.
- **Stopped by a budget on a linked machine**: It stays stopped when the link runs out. To let it go on without that machine, open **Settings → Sharing & access** where the thread is and revoke the link under **Authorized clients**. In the mobile app, choose **Remove** under **Settings → Connections**.
- **A linked machine that moved to a new address**: Linking it again leaves the old link on it. Revoke that one there, in **Settings → Sharing & access**. The threads it stopped go on after 2 minutes.
- **A linked machine with an older T3 Code**: A budget stops the subagents working there, but doesn't count or stop separate threads your agents start there. Update that machine to include them.

## Agents under a thread

An agent can give the agents it starts a due date and an amount of their own, within its own. When one is late or over, the agent above it hears about it, not you.

## Change when you hear, and when it stops

Under **Settings → Threads → Budgets**, for every budget on that environment:

- **Tell me at**: 10% over the amount.
- **Tell me when late by**: 5% of the time the thread was given.
- **Stop a thread at**: 25% over the amount.
- **Warn the agent every**: 5%, from 90% of the budget on.
