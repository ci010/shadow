---
name: image-generation
description: "Generate or edit images: remote text-to-image via OpenRouter (generate_image) in private Shadow Web, or local generation, editing and video via v:skills/diffusion-cpp."
core: true
metadata:
  category: tools
---

# Image generation

Choose the route first — do not silently substitute one for the other:

- **Remote (`generate_image`, OpenRouter)**: quick paid text-to-image in a local, private Shadow Web chat when the user wants an inline image and does not ask for local execution, reference-image editing, or workspace files.
- **Local (`v:skills/diffusion-cpp`)**: read `v:skills/diffusion-cpp` when the user wants local/offline generation, privacy (no external upload), image editing or reference images, video/audio, local weights, workspace files, or when running in BOT, automation, delegated, remote-device, or LayerFS turns.

## Remote OpenRouter (`generate_image`)

Contract: `v:tools/generate_image`. Call directly without extra scripts or imports:

```js
invoke_tool({ name: "generate_image", args: { prompt: "A watercolor fox in a snowy pine forest" } })
```

- **Prompt**: nonempty, up to 2,000 chars; include only what the user wants sent to OpenRouter (no private context by default).
- **Defaults**: omit `provider` and `model` for the saved `openrouter` connection and `bytedance-seed/seedream-4.5`; pass exact IDs only if requested.
- **Confirmation**: the tool opens its own confirmation with the exact prompt, provider and model. Wait for it; do not ask separately or request an API key in chat.
- **Result & errors**: returns one inline raster attachment (no workspace file). On uncertain outcome, charges may have occurred — report and check before another attempt; never retry automatically.
