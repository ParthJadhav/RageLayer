# SvelteKit

```sh
bun run build      # from the repository root, to produce dist/
cd examples/sveltekit
bun install
npm install --no-save --package-lock=false --audit=false --fund=false ../..
bun run dev
```

Svelte has no first-party component, and does not need one: the `<rage-layer>` custom
element is a full toolbar that works here unchanged. The first click imports and
registers the element in the browser.

`src/routes/+page.svelte` also shows the `use:rageLayer` action, which turns any button
into a launcher when you want to supply your own UI.
