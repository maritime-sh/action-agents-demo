# Action Agents demo

A fully working "AI employee" product built end to end on the
[Maritime](https://maritime.sh) SDK. Every agent a visitor deploys is a real
micro-VM on the Maritime fleet: it gets a persona and a starter skill, sleeps
when idle, wakes on message, and (as capacity allows) carries a real email
address and phone number via the identity template.

What it demonstrates for a reseller running one agent per customer:

- **Deploy wizard → `maritime.agents.create`** with a composed persona and a
  per-customer external id. Each persona ships a starter skill that
  auto-installs after deploy.
- **Live chat → `maritime.agents.chat`**: auto-wakes sleeping VMs,
  synchronous reply.
- **Identity card → `maritime.agents.identity`**: the agent's real
  email/phone, with a graceful "provisioning" state while capacity is short.
- **Skills → `maritime.agents.skills.*`**: list, search the hub, install by
  slug or git URL, upload a custom SKILL.md/zip (missing binaries resolve
  automatically inside the agent's own VM), provide env values when a skill
  needs them, download or remove custom skills.
- **Cost panel → `maritime.billing.usage`**: real ledger numbers per agent,
  the rebilling surface (your subscription price vs actual infra cost).
- **Lifecycle → wake/sleep/restart/delete** from the dashboard.

## Run it

```bash
npm install
echo "MARITIME_API_KEY=mk_..." > .env   # mint one at maritime.sh → Developers
npm start                               # http://localhost:4780
```

Optional env:

- `PORT` (default 4780)
- `ACTION_AGENTS_TEMPLATE` (default `openclaw_identity`; set `openclaw` for
  smoke tests without identity provisioning)

## Notes

- Visitor "accounts" are a browser cookie plus a local JSON store. This is a
  demo, not a product: no auth, no payments.
- Deploying an agent debits the backing Maritime wallet the first month of
  hosting ($1). Deleting a never-started agent refunds it automatically.
- The landing page copy only claims what the platform does today: phone +
  email identity, isolated VMs, persistent memory, skills. WhatsApp is
  marked as in the works.
