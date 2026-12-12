# Rain on Glass

**[Try it live](https://rain-on-glass.longmaba.workers.dev)**

A real-time, photoreal "rain on a window at night" effect in WebGL2. The camera sits in a dark room,
focused on the window. Outside is a procedural rainy city, rendered out of focus.

**Run it:** double-click `index.html`. It needs no server, build step, or network, and has no dependencies.
It works in any WebGL2 browser with float render targets (all current desktop Chrome, Edge, Firefox and Safari).
On Windows, the first load spends about 5 s compiling shaders. Chrome caches them after that.

## What it simulates

| Layer | How |
|---|---|
| **Drops** | A CPU particle simulation (`js/sim.js`). Rain impacts follow a power-law size distribution and spray satellite droplets. Drops stay pinned until gravity beats contact-angle hysteresis, then slide in stick-slip motion over a friction field. Drops prefer pre-wetted paths, merge while conserving volume, absorb the droplets they sweep up, and leave beaded trails. |
| **Mist** | Two layers. Outside, a light mist of micro-droplets shares the face with the drops: sliding drops clear paths through it, which slowly re-mist with a noisy front. Inside, condensation from the warm room sits in front of everything. It scatters the light from the drops and the city behind them, so through fogged glass the drops go soft and veiled, the way real ones do. A finger wipe clears only that inner layer and leaves faint streaks; the drops behind the stroke turn crisp, and the patch fogs back over from its edges. The finger is in the room and the drops are outside, so it never touches them. |
| **Water surface** | Every drop and droplet is splatted as an anisotropic, irregular teardrop metaball with an exact analytic gradient. The composite decodes this into a spherical-cap surface with a real contact angle. |
| **Optics** | The drops sit on the outside of the pane. Each pixel is ray-traced through the glass and then the water, using Snell's law with total internal reflection. This produces the sharp, inverted, fisheye image of the city inside each drop: its lower part shows the city-lit clouds above the frame, its upper part the street below. It also produces the dark TIR rim with a thin bright line inside it, Fresnel, and subtle dispersion. The room lamp's glint is its reflection inside the drop's curved surface, so it sits on the side away from the lamp. The room's reflection on the pane lies unbent over the drops. |
| **Behind the glass** | A traced 3D night-city boulevard in HDR, with lit windows, traffic, signals, neon, and wet-street reflections. It goes through a physically based lens defocus (disc bokeh with cat's-eye vignetting and slight longitudinal chromatic aberration) and a very soft scatter blur for the mist. |
| **Camera** | Bloom (Karis-filtered CoD chain), lateral chromatic aberration, natural vignette, ACES tonemapping, and luminance-dependent film grain. |
| **Extras** | Lightning (multi-pulse flicker that lights the clouds, the room, and the clouds seen in the lower part of each drop) and procedural WebAudio rain with glass ticks and thunder. You can drop in an image or video to use as the background. |

## Controls

- **Drag** on the glass to wipe the condensation off with a finger. The drops are on the outside, so they stay, and turn sharp behind the stroke.
- **Drop an image or video** onto the page to see it through the window.
- **H** hides the controls, **Space** pauses, **F** goes fullscreen, **L** triggers lightning, **R** resets.
- The panel has presets (Night drizzle, Downpour, After the storm, Fogged window, Windy squall) and every parameter.
  Double-click a slider label to reset it.
- URL parameters: `?preset=Downpour`, `?seed=7`, `?ui=0`, `?warm=25` (pre-warm seconds), `?fps=30`
  (frame-rate cap), `?bgfps=20` (background refresh rate), `?bloomevery=2` (reuse the bloom between
  background refreshes), and any parameter key, e.g. `?fogAmount=0.5&dropSize=1.3`.
- **Layer view:** `?layerView=1..5` (or the Quality panel) shows a single intermediate layer: 1 the sharp
  city, 2 its bokeh, 3 the mist map, 4 the water drops as a normal map, 5 the raw composite.

## Portable single-pass shader

`shadertoy/rain_on_glass.glsl` is a fully procedural, single-pass version in Shadertoy format. It needs no buffers
and no CPU simulation. Optionally, an image or video in `iChannel0` replaces the city. Paste it into
Shadertoy, or port it to Unity, Unreal or Godot as a full-screen material; the porting notes are in the file header.
`shadertoy/preview.html` runs it locally.

## Deploy

The live site is a static-assets-only Cloudflare Worker (`wrangler.jsonc`). `.assetsignore` makes sure
only the app and `shadertoy/` are uploaded:

```
npx wrangler deploy
```

Any static host works too: the app is plain files, so you can serve the folder as it is.

## macOS wallpaper app

`macos/` is a small native app that runs the effect as a live desktop wallpaper: one window per display
behind the desktop icons, hosting this same `index.html` in a `WKWebView`. It lives in the menu bar
(presets, rain, fog, wind, lightning, sound) and has a Settings window for every parameter, the scene
behind the glass (the night city, your desktop picture, or any image or video), quality and frame rate.
It stops drawing while the screen is locked or asleep, and optionally on battery.

```
cd macos
make run        # build (Release) and open build/Rain on Glass.app
make test       # unit + WebKit integration tests
make dmg        # Developer ID signed build/Rain-on-Glass-<version>.dmg
make project && open RainOnGlass.xcodeproj
```

It needs macOS 14+, Xcode 26+ and [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`); the
Xcode project is generated from `macos/project.yml`. The app bundles `index.html`, `css/` and `js/` at build
time and drives the page through `window.RAIN` (`setParams`, `setMaxFps`, `setSuspended`).

`make dmg` signs with the Developer ID certificate in your keychain (`SIGN_IDENTITY` picks one by name).
`make dist` builds fresh from source, notarizes and staples the app through the Apple ID signed into
Xcode (no separate notarytool profile needed) and packs it into a signed disk image.

The store is [Polar](https://polar.sh) (merchant of record): a $4.99 one-time product whose download
benefit is the disk image. The panel shows a buy card linking to the checkout (`rg-buy-url` in
`index.html`). After paying, buyers land back here with a customer session token and the card turns into
their download; Polar also emails them the link. The catalog is rebuilt by
`tools/polar-setup.py` (tokens and state stay outside the repo in `~/.config/rain-on-glass-polar/`).

## The film

`video/` is the 46 s motion-design film about how this was made. It's a web page whose every frame is a
pure function of time. The rain in it is the real app, embedded live and stepped frame by frame. The
soundtrack is in `video/audio/`, and both read their timing from `video/cues.js`.

```
node video/render.js                      # full 1080p60 render -> out/video/film.mp4 (muxes video/audio/mix.wav)
node video/render.js --sheet 1            # contact sheet, one frame per second
node video/render.js --stills 2.5,29.2    # single frames
node video/audio/build.js                 # rebuild the mix (needs the source WAVs, see below)
```

The finished mix (`video/audio/mix.wav`) is committed. The source one-shots and stems are not, to keep the
repo small; `video/audio/src/SOURCES.json` records how each one was generated. `film/` contains a
rendered copy and a standalone local player.

## Layout

```
index.html, css/style.css      page + control panel
js/params.js                   parameter schema, presets, uniform mapping
js/shaders/common.js           shared GLSL (hashes, noise, ACES, sRGB)
js/shaders/scene.js            procedural night city (HDR) + image/video mode
js/shaders/blur.js             lens bokeh gather + dual-Kawase blur
js/shaders/water.js            metaball drop field, fog-state update, trail stamps
js/shaders/glass.js            the optical composite
js/shaders/post.js             bloom, CA, vignette, ACES, grain
js/gl.js, js/renderer.js       WebGL2 helpers and the 9-pass pipeline
js/sim.js                      drop physics
js/audio.js, js/ui.js          procedural sound, control panel
js/main.js                     bootstrap, loop, input, lightning, capture hooks
film/                          rendered film and standalone local player
video/                         the film itself: motion-design page, cue sheet, renderer, soundtrack
macos/                         native macOS live-wallpaper app (menu bar + Settings)
wrangler.jsonc, .assetsignore  Cloudflare Worker (static assets) config
docs/CONTRACT.md               module interfaces and the realism target list
tools/                         headless test & capture tools (see below)
```

## Development tools

These need `npm install` in `tools/` (puppeteer-core) and Chrome. They drive headless Chrome on the real GPU.

```
node tools/shadercheck.js                 # compile + link every shader program
node tools/compiletime.js                 # cold compile time per program
node tools/test-sim.js                    # simulation test suite (determinism, volume conservation, ...)
node tools/capture.js --url "index.html?seed=3&preset=Downpour" --t 3 --out out/a.png [--seq 8 --dt 0.12] [--flashAt 2.9]
node tools/preview-scene.js               # background city alone (sharp / bokeh / fog)
node tools/preview-optics.js              # synthetic drop optics test sheet
node tools/preview-shadertoy.js           # render the single-pass shader + 1080p benchmark
node tools/loop-check.js                  # frame cap + suspend hooks (live loop)
```

`capture.js` adds `capture=1` to the URL. In capture mode the simulation, lightning and grain are
deterministic per seed, and `window.RAIN.advance(seconds)` steps the simulation at a fixed 1/60 s.
