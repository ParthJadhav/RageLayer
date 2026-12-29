# RageLayer

## 2.2.1

### Patch Changes

- [#137](https://github.com/ParthJadhav/RageLayer/pull/137) [`4d2cfd8`](https://github.com/ParthJadhav/RageLayer/commit/4d2cfd844134d919361bceecc95e96a569ede35d) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Arrow keys in the React and Vue toolbars now move from the focused button. Hovering another tool still previews its hint but no longer makes keyboard focus jump.

- [#58](https://github.com/ParthJadhav/RageLayer/pull/58) [`7de3282`](https://github.com/ParthJadhav/RageLayer/commit/7de3282fb38a339454d05b15afa3877871823827) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Pages taller than 12,000px keep the content below that point visible and clickable while the layer is open, including content added later by infinite scroll. It used to disappear until the layer closed.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Closing RageLayer during a snapshot now cancels its pending image downloads so they stop holding up other requests from the page.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots open faster on pages with canvas charts by skipping a separate animation frame after each canvas image decodes.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots start faster on pages with long lists of plain rows inside closed details. The default snapshot keeps the summary and skips the rows when the browser confirms the content is hidden.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots start faster when a closed `<details>` contains a plain table. The default snapshot keeps the summary and skips the table when the browser confirms the content is hidden.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Reduce the JavaScript downloaded when loading RageLayer directly from a CDN or file server. The package keeps its original function names, tree-shaking annotations and source maps.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots open faster on pages with videos by skipping an animation frame after each captured video image decodes.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Speed up collision checks when two detailed custom cutouts touch. The solver can skip groups of vertices that cannot affect the contact.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Reduce pauses during long diagonal chainsaw and laser cuts by skipping hit tests far from the blade.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Skip blank effects frames when fire, bugs and particles scroll out of view. They keep simulating and reappear when you scroll back.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Dragging the chainsaw or laser cutter across a large area spends less time checking which pieces of the page have come loose.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Clearing damage and restoring history on solid backgrounds now take less time, especially on tall pages. RageLayer reuses the capture’s transparency information to rebuild the page’s shape.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - On an unchanged page, live capture can reuse the initial page copy for its first refresh instead of cloning the whole body again when RageLayer hides it.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Long sessions with repeated cuts and repairs use less memory because the page no longer keeps an empty index entry for each old wound.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots open faster on pages with many CSS custom properties and labels drawn with `::before` or `::after`. Matching values can now be inherited when the only stylesheets in the copy are simple generated labels.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Speed up snapshot capture of large, closed native dropdowns with labeled option groups by skipping unused choices when the control has a known size.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Holding the 3D Hammer still now lets the engine stop drawing once the swing and effects settle. Moving the pointer, scrolling, or releasing the button wakes it again.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Holding the 3D Laser Cutter still uses less graphics work while the heat shimmer keeps moving.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots open faster on pages with plain article cards or code listings inside containers with computed `display: none`.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots open faster on pages with large hidden lists. The default snapshot capture skips plain rows inside containers with `display: none` and checks again on each capture.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots start faster on pages with plain rows in hidden tables, closed dialogs and hidden forms. The default snapshot skips those rows only when the container has computed `display: none`.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots open faster on pages with many CSS custom properties. Descendants can now inherit matching values from the captured parent, avoiding thousands of repeated declarations.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots open faster on pages with many CSS variables and inline styles such as `position: relative`. Elements that declare their own inline variables still copy them explicitly.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Moving between controls in `<rage-layer>` with a pointer or arrow keys now keeps the same buttons and icons in place. The hint and tab stop update without repeatedly restoring keyboard focus.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Keep the active tool, damage and undo history when a host moves `<rage-layer>` or an ancestor with `moveBefore()` in supporting browsers.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Large pieces cut loose with the chainsaw now drop with a shorter pause, especially when the cut has a jagged outline.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Speed up snapshots of pages with large hidden JSON payloads by leaving their text out of the image when the default capture filter can safely do so.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Live capture starts faster on pages with many animated elements. It also resynchronizes animations faster when a page change forces it to rebuild the mirror.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Reduce pauses when a single chainsaw movement cuts across a wide page.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Muting sound now lets existing effects fade out, then suspends audio processing until the next sound plays.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Speed up particle and tool hit tests after long diagonal chainsaw or laser cuts.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - RageLayer opens a little sooner on tall pages with a solid background. It no longer reads the whole snapshot back to look for see-through areas when the background colour already rules them out.

- [#59](https://github.com/ParthJadhav/RageLayer/pull/59) [`943ded8`](https://github.com/ParthJadhav/RageLayer/commit/943ded888b5335ff6db5e33f32f4a9a74f587950) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - The page no longer keeps its old height when it gets shorter while RageLayer is open. Widening the window, rotating a phone or making the window less tall used to leave a blank area to scroll into below the content.

- [#131](https://github.com/ParthJadhav/RageLayer/pull/131) [`1c41010`](https://github.com/ParthJadhav/RageLayer/commit/1c41010882da924832f3105929f672c9727043c4) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Use the red panic button logo in the README, documentation and live demo.

- [#57](https://github.com/ParthJadhav/RageLayer/pull/57) [`2857fd5`](https://github.com/ParthJadhav/RageLayer/commit/2857fd5ee583cb88b9e511d180f0dbbd759b32b1) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Scrolling no longer leaves the tool behind. When the page scrolls under a still mouse, the tool stays under the pointer, and a held tool such as the flamethrower works on the spot now beneath it.

- [#60](https://github.com/ParthJadhav/RageLayer/pull/60) [`5f994ec`](https://github.com/ParthJadhav/RageLayer/commit/5f994ecac2126ad97a8598dbf91da54f741af375) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - RageLayer now aligns the page copy with the document on relatively or absolutely positioned bodies, including centred pages with a maximum width. This prevents the copy from shifting and clipping at the right edge. Transformed and moving bodies keep their previous placement until that ends, and independently scrolling bodies always do.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Pages with large native dropdowns open faster in snapshot mode. RageLayer skips copying unused options when the closed control has a known size and the default capture filter is in use.

- [#56](https://github.com/ParthJadhav/RageLayer/pull/56) [`ddaa230`](https://github.com/ParthJadhav/RageLayer/commit/ddaa230da25aa8776b31a88037abfb671b8c6702) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Quick taps now show their damage. A hammer blow pressed and released before the next frame, or fired with `engine.strike()`, shows its crack right away in Chrome instead of staying invisible until later damage, and so do the cracks around bullet holes.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Speed up repeated tool movements across holes left by large detached pieces.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Experimental live capture now draws the page mirror only during capture and refresh. CSS animations keep running between refreshes without triggering a full canvas draw on every frame.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Closing a snapshot now cancels its pending font and stylesheet downloads so the page can reuse those connections sooner.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Closing RageLayer during a snapshot now restores sticky headers and fixed controls immediately, even if an image never loads.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - The React toolbar now skips rebuilding its buttons when a parent component re-renders without a toolbar change.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshot captures combine simultaneous requests for the same cross-origin web font file. Same-origin requests stay independent so a response cannot change the cookies used by another face. Later stylesheet imports fetch the file again, and each face handles redirects, no-store responses, HTTP 206 responses and empty files separately.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots open faster on large pages that inherit thousands of CSS custom properties. Elements that share the same values now count the array only once against the capture memory limit.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshot capture skips unused Unicode subsets of a loaded web font. It includes fonts used only in generated content, follows stylesheet imports without adding rules to the page and respects the browser's normal cache policy.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshot capture starts faster on large pages by checking for inline frames only when copying the display property. It still copies every computed style.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots now fetch a repeated image once per capture. Reopening RageLayer keeps images with different query strings distinct and retries images that failed to load.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots open faster on pages that repeat the same SVG icon through a local `xlink:href`. Simple icons now share one copy of the symbol per capture.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Changing `sound` or writing the same `initial-tool` on a connected `<rage-layer>` now keeps the current tool, undo history and focus without capturing the page again. Rewriting a present `sound` attribute also preserves the visitor's mute choice.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - The Vue toolbar skips rebuilding its buttons when a parent re-renders with fresh inline options and the toolbar state is unchanged.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshot capture now skips unnecessary size measurements on sticky headers, reducing the time it takes to open RageLayer on pages with many sticky elements.

- [#138](https://github.com/ParthJadhav/RageLayer/pull/138) [`3f242f7`](https://github.com/ParthJadhav/RageLayer/commit/3f242f7201061ff7abc32c6c9b243d7265a38f1d) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Calling `engine.strike()` while a finger is still down no longer leaves the drawn tool stuck at the strike position. It follows the mouse again right away, without needing another click.

- [#53](https://github.com/ParthJadhav/RageLayer/pull/53) [`1b065cf`](https://github.com/ParthJadhav/RageLayer/commit/1b065cf3da13d7cc5c1084d42f1441aab008c898) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Sticky headers stay where they are on screen when RageLayer opens on a scrolled page, instead of jumping back to their original place near the top of the document. A fixed element whose background sits behind its content on a negative `z-index` no longer loses that background in the snapshot.

- [#136](https://github.com/ParthJadhav/RageLayer/pull/136) [`07d2542`](https://github.com/ParthJadhav/RageLayer/commit/07d25429e15f2ea1b8a489f17b1644ac1415a0df) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Calling `engine.setSound()` now emits `soundchange` when the setting changes, so an open toolbar immediately shows the correct sound state and toggles it on the next click.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Start snapshots faster on pages with long, hidden suggestion lists for text inputs. The default capture keeps a suggestion for the native indicator and preserves lists used for slider ticks.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Snapshots open faster on galleries of videos that show a poster before a media source is selected. RageLayer loads the first poster from each origin on its own, then up to eight at a time.

- [#130](https://github.com/ParthJadhav/RageLayer/pull/130) [`e5e509e`](https://github.com/ParthJadhav/RageLayer/commit/e5e509ed15e35e2ef7ee5dade055cbc135cacd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Spraying water on a shaded snapshot now uploads only the washed area until a tool or host gains direct access to the page surface. This saves GPU upload bandwidth on tall pages.

## 2.2.0

### Minor Changes

- [#44](https://github.com/ParthJadhav/RageLayer/pull/44) [`9ac29c3`](https://github.com/ParthJadhav/RageLayer/commit/9ac29c339ad43aaff028649bd1d0aa999a66dae2) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Use `await engine.whenReady()` to wait for page capture without polling. It returns the active capture mode or `"idle"` for overlay-only mode and supports cancellation with an AbortSignal.

### Patch Changes

- [#46](https://github.com/ParthJadhav/RageLayer/pull/46) [`7246ada`](https://github.com/ParthJadhav/RageLayer/commit/7246adadf316cb2caf7cd9e8a1fbc45d8e946939) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Saved snapshots now include fire, smoke, sparks and debris while post-processing is active. Opening the layer no longer shifts a page down when its first element's top margin collapses through `<body>`.

- [#49](https://github.com/ParthJadhav/RageLayer/pull/49) [`9de7c55`](https://github.com/ParthJadhav/RageLayer/commit/9de7c556b1aeb883a4460467a100e61f31173eb1) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Pages that set no background keep the browser's own page colour, white or near black in dark mode, instead of showing the dark void everywhere as soon as the layer opens.

- [#42](https://github.com/ParthJadhav/RageLayer/pull/42) [`c858ed4`](https://github.com/ParthJadhav/RageLayer/commit/c858ed4c83929f3c73e3654b328f1beefab9e440) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Keep the invisible live capture copy out of keyboard navigation and the accessibility tree.

- [#45](https://github.com/ParthJadhav/RageLayer/pull/45) [`c745bf7`](https://github.com/ParthJadhav/RageLayer/commit/c745bf78be5536b2d3690541ff9c83f173e17ad0) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Follow changes to Reduce Motion while a session is open. Enabling it stops camera shake immediately, even when paused, and removes the vignette fade. Explicit boolean overrides stay fixed.

- [#47](https://github.com/ParthJadhav/RageLayer/pull/47) [`42a116f`](https://github.com/ParthJadhav/RageLayer/commit/42a116f1fd56994c75572cdc10d2ddd899327b54) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Keep a session intact when it is interrupted. Resizing or rotating while the page is being captured no longer leaves the old layout on screen, and returning with Back or Forward keeps the real page hidden behind the damage. Fields, including those inside web components, keep Cmd/Ctrl+Z and every other shortcut key.

- [#43](https://github.com/ParthJadhav/RageLayer/pull/43) [`c26c6d9`](https://github.com/ParthJadhav/RageLayer/commit/c26c6d9100fa2cd8b16d182d56f1e1e2da0cbd62) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Keep the page and effects visible when the browser loses a WebGL context: the page falls back to its 2D surface, effects skip post-processing, and both shaders come back with the current damage once the context is restored.
  
  Keep camera shake inside the overlay so a strike cannot add scrollbars and trigger a fresh page capture that clears the damage.

## 2.1.3

### Patch Changes

- [#29](https://github.com/ParthJadhav/RageLayer/pull/29) [`41bb2ff`](https://github.com/ParthJadhav/RageLayer/commit/41bb2ff3cb640d50e779b6af851c8a4bafd8b222) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Polish the built-in destruction experience: keep fire alight longer, make acid pour and persist from a procedural jar, add red-hot laser-cut lips, fix the water-hose toolbar icon crop, and remove Gravity Gun from the default tool lineup.

## 2.1.2

### Patch Changes

- [#25](https://github.com/ParthJadhav/RageLayer/pull/25) [`5de7d62`](https://github.com/ParthJadhav/RageLayer/commit/5de7d62ac6944c66c9e9a7d088d87ebd491a936a) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - fix: cancelled gestures discard queued pointer moves; pointer input extracted from the engine
  
  Administrative gesture cancellation (undo, redo, clear) now drops any pointer
  moves still queued for the frame — previously the next frame could replay
  pre-undo movement through the active tool and land fresh damage on the pixels
  the undo had just restored. Pointer handlers also stop reacting once the
  engine is disposed, not just while paused.
  
  Internally, the full pointer gesture lifecycle (event binding, pointer
  capture, bounded move coalescing, cancellation, scripted strikes) moved out of
  `RageLayerEngine` into `src/pointer-input.ts` behind a narrow host interface,
  with direct unit tests; the write-only perf-counter types moved to
  `src/perf-counters.ts`, and narrow-phase collision was decoupled from the
  physics `Body` via a minimal `CollisionBody` contract. No public API changes.

## 2.1.1

### Patch Changes

- [#23](https://github.com/ParthJadhav/RageLayer/pull/23) [`186ed09`](https://github.com/ParthJadhav/RageLayer/commit/186ed09e59a332fb72283df7c39c10102fd280ad) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - perf: cache the void mask as an inverse-alpha band and erase with destination-out on slow-canvas browsers
  
  The frame's "void mask" — which clips surface-bound effects (bugs, water,
  flames) to the page's surviving pixels — used to be one full-band
  `destination-in` draw of the content surface. On CPU-rasterized Canvas2D
  (Firefox/Gecko, and WebKit's non-GL path) that op is doubly poisonous: it
  touches every pixel of the fx canvas, and it knocks the canvas off the
  accelerated path so every later canvas-source draw in the same frame (smoke,
  steam, flame sprites) pays a fixed toll. Heavy water and bug scenarios ran
  3–5× slower than Chrome at desktop viewports.
  
  Browsers whose canvas→GL upload probe reads slow now mask with one
  `destination-out` draw of a cached inverse of the visible band's page alpha
  (opaque where the page is gone, including past the document's edges) —
  fx · (1 − holes) is exactly fx · pageAlpha, and `destination-out` leaves
  pixels outside its source untouched, so nothing deopts. The cache rebuilds on
  scroll or resize and otherwise refreshes only the accumulated surface-damage
  rect. Independently, the opacity map now tracks which 128px cells might be
  missing alpha, so frames with no holes in view skip the mask outright in
  every browser; fast-canvas browsers (Chrome) keep the original single
  `destination-in` draw. Interleaved A/B on Firefox at 1904×1034: flood and
  swarm gain ~17ms/frame, mayhem ~2ms, inferno and singularity unchanged;
  Chrome is unchanged.

## 2.1.0

### Minor Changes

- [#21](https://github.com/ParthJadhav/RageLayer/pull/21) [`8eb21a7`](https://github.com/ParthJadhav/RageLayer/commit/8eb21a7b739536cb453028cad41c01d2076e87a4) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Probe canvas→texture upload cost at runtime and keep the WebGL surface shading and post-FX bloom on their plain-2D fallbacks where uploads are slow. Chromium uploads canvas sources GPU-to-GPU (~0.01 ms) and keeps the full pipeline; Firefox and WebKit currently pay a fixed multi-millisecond toll per upload call, which made heavy scenes run at single-digit FPS (measured 4.5 → 45 FPS on the worst-case stress scenario in Firefox, 13 → 60 FPS in WebKit). Destruction visuals are unchanged on those browsers — only glass-edge shading, page warp, bloom, and heat shimmer switch off. The probed cost is reported as `sample.gpu.uploadCostMs` in performance snapshots, and a Playwright-based cross-browser stress runner (`bun run perf:browsers`) drives the same scenarios in Firefox, WebKit, and Chrome.

## 2.0.0

### Major Changes

- [#19](https://github.com/ParthJadhav/RageLayer/pull/19) [`eb78b20`](https://github.com/ParthJadhav/RageLayer/commit/eb78b20310d6b791da3e98d180d3fa755cb0e916) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Remove keyboard aiming and the whole-page collapse
  
  Two toolbar actions are gone, along with everything behind them.
  
  **The collapse action.** The `X` shortcut, the toolbar button, `engine.collapse()`, the
  element-by-element fall queue, and the `collapseMs` field of `PerformanceFrameBreakdown`.
  `harvestElements` still measures the page — `engine.demolish(x, y)` continues to knock individual
  elements loose, and `elementsInBand()` is still exported if you want to drive a wave yourself.
  
  **Keyboard aiming.** The `A` shortcut, the crosshair button, the arrow/`Enter`/`Esc` handling, the
  on-canvas reticle, `engine.setAim()`, `engine.aim`, `ToolbarModel.startAiming()`/`stopAiming()`/
  `moveAim()`/`strikeAtAim()`, the `aimStep` and `strikeHoldMs` model options, `ToolbarState.aim`,
  `ToolbarState.announcement` and its live region, and the `keyboardCursor`, `keyboardCursorHint`,
  `keyboardMoved` and `keyboardStruck` strings.
  
  ### Accessibility impact — please read
  
  Aiming mode was how a visitor without a pointing device actually *used* a tool. The toolbar remains
  fully keyboard-operable, but the canvas is a pointer surface and now has no built-in keyboard route:
  a keyboard-only visitor can select the hammer and not swing it.
  
  `engine.strike(x, y, { holdMs })` is unchanged and still public. It runs the same `onDown`/`onUp`
  pair a click produces and takes a history checkpoint, so a host that needs keyboard operation can
  rebuild it — supplying the cursor, the key handling, and the live region itself. Treat RageLayer as
  strictly optional decoration and keep real content and controls out from behind it.
  
  ### Migration
  
  - `engine.collapse()` — no replacement. Call `engine.demolish(x, y)` per element, or
    `engine.fracture(x, y, r, { power })` across the viewport.
  - `engine.setAim()` / `engine.aim` — track the cursor in your own state and draw it yourself.
  - `model.strikeAtAim()` — call `engine.strike(x, y, { holdMs: 260 })` with your own coordinates.
  - `state.aim` / `state.announcement` — removed from `ToolbarState`; own them in the host.
  - Custom `strings` objects: the four `keyboard*` keys and `collapse` are no longer read.
    `Partial<RageLayerStrings>` will now reject them as unknown properties.
  - `TOOLBAR_ICONS` no longer has `aim` or `collapse` entries, and `ToolbarIconName` no longer
    includes those names.
  - `PerformanceFrameBreakdown.collapseMs` — removed; the time it measured no longer exists.
  
  `formatString` is still exported, though no built-in string carries a placeholder now.

## 1.0.0

### Major Changes

- [`a084549`](https://github.com/ParthJadhav/RageLayer/commit/a0845493e9e14483ce1e5aa886ffa635478f97ee) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Remove tool loadouts and show the complete toolset everywhere. The `ragelayer/loadouts` entry point,
  `BUILT_IN_LOADOUTS`, `createToolLoadout()`, `resolveToolLoadout()`, the `loadout` option on
  `mountRageLayer()` / `createRageLayer()`, the `loadout` prop on the React and Vue components, and the
  `loadout` attribute on `<rage-layer>` are all gone. Every toolbar now registers and shows all sixteen
  built-in tools; pass a `tools` array to narrow the set. `mountRageLayer()` selects `"hammer"` when
  `initialTool` is omitted, as it already did without a loadout.

  Redesign the toolbar. Action buttons are single-path SVG icons drawn in `currentColor` instead of
  emoji, so their idle, hover and disabled states are driven by one colour token — disabled controls
  dim their ink rather than washing out the whole button, which had left undo and redo nearly
  invisible. The bar, hint pill and status chip share one set of surface tokens, the selected tool
  carries a tinted fill plus a dock-style accent marker, and buttons are 40px on desktop and a full
  44px once the row scrolls on narrow screens. `ToolbarButton.glyph` and `ToolbarButton.fontSize` are
  replaced by `ToolbarButton.iconPath`; the new `TOOLBAR_ICONS`, `toolbarIconSvg()` and
  `toolbarIconElement()` exports let a host-built toolbar render the same icons.

- [#10](https://github.com/ParthJadhav/RageLayer/pull/10) [`cecc8f2`](https://github.com/ParthJadhav/RageLayer/commit/cecc8f2b1bc745387bdc19fda099373b5638c292) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Rename the last `Destroyer*` public names to match the package. `DestroyerEngine` is now
  `RageLayerEngine`, `DestroyerEngineApi` is `RageLayerEngineApi`, `DestroyerOptions` is
  `RageLayerEngineOptions`, `DestroyerStrings` is `RageLayerStrings`, `DestroyerToolStrings` is
  `RageLayerToolStrings`, and the `<rage-layer>` element property `destroyerEngine` is
  `rageLayerEngine`. There are no deprecated aliases — the old names are gone, and
  `bun run check:package` asserts they stay gone.

  Migration is a rename in place; no behaviour, option, or DOM contract changed. Entry points
  (`ragelayer/react`, …), attributes (`data-ragelayer-*`) and events (`ragelayer-close`,
  `ragelayerchange`) were already correct and are untouched.

  The demo toolbar also showed a stale `Destroyer` brand label; it now reads `RageLayer`, matching
  every other piece of display text.

- [`a084549`](https://github.com/ParthJadhav/RageLayer/commit/a0845493e9e14483ce1e5aa886ffa635478f97ee) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Replace configurable page materials with one fixed wood-like physical response. This removes the
  material registry, material definitions and DOM material attributes from the public API. It also
  removes Freeze Ray, Wrecking Ball, and Glitch Gun, reducing the built-in set to 16 tools: seven base,
  five heavy, and four advanced.

  Laser Cutter now cuts structure immediately like the Chainsaw and drops isolated pieces. Acid
  Sprayer keeps visible and structural impacts aligned and spreads a short, bounded distance around
  each deposit, with a persistent reaction rim that stays clipped to surviving wood. Fire spreads
  across surviving content with a coherent baked flame body and a bounded smoke plume. Paintball
  supports automatic fire while held, and the Water Hose uses a compact pressure-nozzle model. The
  Gun model now has a more complete silhouette, working slide, and firing-cadence recoil.

  Toolbars also keep usage hints visible, share keyboard aiming and translations across React, Vue,
  and the custom element, and provide non-shrinking 44px touch targets on narrow screens.
  Built-in cooldowns, gesture paths and delayed effects are now isolated per engine, so simultaneous
  mounted layers cannot advance or clear one another's tool state. Timed effects continue after tool
  switches, while settled built-ins stop requesting idle animation frames even when their 3D model
  remains visible under a stationary pointer. Waking an idle loop no longer integrates its sleeping
  interval, and faded tool-audio loops are stopped and disconnected instead of processing silently.

### Patch Changes

- [`a084549`](https://github.com/ParthJadhav/RageLayer/commit/a0845493e9e14483ce1e5aa886ffa635478f97ee) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Live capture mode now shows DOM mutations. The mirror's repaint fast path redraws a mounted clone, so a counter ticking in page DOM — or anything inserted after the capture — never appeared on screen. A `MutationObserver` on the capture root (mutations inside `captureFilter`-excluded elements don't count) now marks the mirror stale so the next refresh re-clones, and the refresh loop presents the recomposed band itself so an idle page — whose frame loop is parked — actually shows it.

- [`278287c`](https://github.com/ParthJadhav/RageLayer/commit/278287c55ea964fcd02a35216ae53204ddbdd1c8) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Display text now reads `RageLayer` consistently. Console warnings use the `[RageLayer]` prefix instead of `[ragelayer]`, and shared screenshots download as `RageLayer-<timestamp>.png`. The package name, entry points (`ragelayer/react`, …), DOM attributes (`data-ragelayer-*`), and events (`ragelayer-close`, `ragelayerchange`) are unchanged — npm forbids uppercase in package names, and the DOM contracts stay case-stable.

## 0.6.1

### Patch Changes

- [`67a435e`](https://github.com/ParthJadhav/RageLayer/commit/67a435e8f7f4d0e146156d321eafbf28d069c4fd) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Harden npm releases with token-free trusted publishing and retry registry artifact downloads while a new version propagates.

## 0.6.0

### Minor Changes

- [`dcad2c8`](https://github.com/ParthJadhav/RageLayer/commit/dcad2c8e1d3f56e73d2a7c1b019f89b81e838096) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Rename the package and project to RageLayer. Public framework components and lifecycle helpers now use the `RageLayer` name, the Svelte action is `rageLayer`, and the custom element is `<rage-layer>`. Package-prefixed DOM attributes, events, constants, CSS hooks, and development environment variables now use the `ragelayer`, `RAGELAYER`, or `rl-` prefix.

## 0.5.0

### Minor Changes

- [`b3b99ea`](https://github.com/ParthJadhav/RageLayer/commit/b3b99eab59d80ddb01c08d4e1daa93f87f514ba5) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Rename the package and project to RageLayer. The React and Vue components are now `RageLayer`, lifecycle helpers are `createRageLayer`, `mountRageLayer`, and `useRageLayer`, the Svelte action is `rageLayer`, and the custom element is `<rage-layer>`. Package-prefixed DOM attributes, events, constants, and development environment variables now use the `ragelayer` or `RAGELAYER` prefix.

## 0.4.0

### Minor Changes

- [`1289409`](https://github.com/ParthJadhav/RageLayer/commit/12894091dc19266d5c91320c49709ace7bdc7f79) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Add a framework-neutral lifecycle controller, a headless React hook, a Vue composable, and a
  Svelte action. Publish explicit `react`, `vue`, and `svelte` entry points, preserve React's client
  boundary for Next.js, reduce the package contents, and add a documentation site and reliable npm
  release workflow. The engine now defaults sound off and follows `prefers-reduced-motion` for camera
  shake and nonessential UI transitions.

  Add size-focused `engine`, `tools`, `tools/heavy`, and `lazy` entry points; configurable procedural
  model scaling; exact built-in icon silhouettes that avoid canvas readbacks; explicit pause/resume;
  automatic hidden-tab suspension; data-saver quality detection; dynamic-layout observation; and
  robust primary-pointer capture/cancellation for touch and pen input.

  Add six advanced tools—Gravity Gun, Laser Cutter, Acid Sprayer, Wrecking Ball, Sticky Bombs, and
  Glitch Gun—with split loading and measured procedural-model bounds. Add material-aware fire,
  fracture, laser, acid, and electrical behavior; seven bounded spatial tool combos; opt-in,
  pixel-budgeted destruction undo/redo; immutable built-in and custom tool loadouts; and a typed
  state-isolated custom-tool SDK. Publish `tools/advanced`, `loadouts`, and `sdk` entry points and
  cover them in consumer fixtures, the live demo, package validation, and documentation.

  Cap the transient effects layer at CSS-pixel resolution by default to avoid DPR-squared
  Canvas2D-to-WebGL upload cost, with an `effectsPixelRatio` override for explicit supersampling.
  The balanced adaptive-quality tier now disables the measured post-processing bottleneck immediately
  instead of retaining it until a second downgrade.

- [`1289409`](https://github.com/ParthJadhav/RageLayer/commit/12894091dc19266d5c91320c49709ace7bdc7f79) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Add a ready-made toolbar for every stack, keyboard-operable tools, translatable strings, and a
  channel for reporting degradation.

  - `ragelayer/element` registers `<rage-layer>`, a complete toolbar in a shadow root
    that works unchanged in Svelte, Angular, Solid, Qwik, Astro and plain HTML. `/vue` now exports a
    `RageLayer` component alongside the composable. Both, and the React component, render one
    shared `ToolbarModel`, published as `ragelayer/toolbar` for hosts building their own UI.
  - Keyboard aiming makes the tools reachable without a pointer: `A` places a cursor on the page,
    arrows steer it, `Enter` uses the tool, and moves and strikes are announced. The underlying
    `engine.strike(x, y, { holdMs })` and `engine.setAim()` are public, and a keyboard blow is
    undoable like any other. Custom tools need no changes to be reachable this way.
  - Every user-visible string, including tool names and hints, can be replaced through `strings`, so
    the toy can be translated or reworded. `DEFAULT_STRINGS` and `resolveStrings()` are exported.
  - `onError` (option, `engine.onError()`, `engine.error` and an `"error"` event) reports the
    failures that were previously only a `console.warn`: capture failure, live-capture fallback,
    element-harvest failure, a missing text mask, and page-height truncation. Registering a handler
    silences the matching warning so nothing is logged twice.
  - `engine.historyEnabled` distinguishes "undo is on" from "there is something to undo", so a
    toolbar can show its undo controls from the start instead of having them appear mid-session.

### Patch Changes

- [`1289409`](https://github.com/ParthJadhav/RageLayer/commit/12894091dc19266d5c91320c49709ace7bdc7f79) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Bundle the `html-to-image` capture code into the package as a lazily-loaded chunk and drop the
  runtime dependency. Loading `dist` directly in a browser (the demo, harnesses, benchmarks, CDN
  usage) previously failed to resolve the bare specifier and silently degraded to overlay mode —
  no destructible page content, no fracture debris, and content-dependent tools (laser cutter, acid
  sprayer, bugs, demolition chunks) did nothing.

  Fix the broom leaving a trail of phantom torn-edge rings on intact pages: `ContentLayer.restore`
  now composes its pristine disc on a scratch canvas and stamps it in one draw, instead of a
  clip + clear + draw sequence that antialiased the rim twice and left a partial-alpha seam the
  surface shader shaded as a wound.

  Make the Glitch Gun read on light backgrounds: corruption now tears real page slices sideways and
  composites its interference bars with `difference` instead of `screen`, which was nearly invisible
  against white.

  The demo toolbar now exercises the full public surface: built-in loadout switching, undo/redo,
  whole-page repair, snapshot download, sound and pause toggles, combo toasts, and a live
  fps/capture status readout.

- [`1289409`](https://github.com/ParthJadhav/RageLayer/commit/12894091dc19266d5c91320c49709ace7bdc7f79) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Test the destruction pipeline for real, and harden the release path.

  Unit tests now run against a DOM with a real Canvas2D rasterizer, so the coverage map, wound
  compositing, physics solver and every built-in tool are asserted on actual pixels rather than
  mocks — 274 tests, up from 57, taking line coverage from 44% to 85%. A new runtime suite
  (`bun run test:browser`) drives the built package through headless Chrome and asserts what a
  visitor sees: the page is captured, the WebGL2 surface shader comes up, tools punch real holes,
  undo restores them, and disposing puts the real page back. Both run in CI, with coverage floors
  and a per-module gate.

  Also fixes `import "ragelayer/element"` throwing when evaluated on a server, and stops
  bundlers from tree-shaking away the element's registration.

## 0.3.0

### Minor Changes

- [`ce9a406`](https://github.com/ParthJadhav/RageLayer/commit/ce9a406f3b6b43d37512b7c3ebfcfc856855458e) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Realistic feedback effects, all procedural and physically motivated:

  - **Impact dust** — rigid debris chunks that land hard (or slam into each other) now knock a puff of pale paper dust loose at the contact point. Hooked into the physics solver's contact pass with a hard impulse threshold, rate-gated, and scaled by the quality profile.
  - **Ember dynamics** — burning pages shed drifting embers that ride the thermal plume, sway, flicker, and cool through the full white-orange → orange → dull-red arc (new `emberDark` sprite) before dying.
  - **Bullet ricochet** — an occasional round glances off instead of biting clean: a tight spark fan and exit streak leave along the deflected barrel line (aimed off `engine.toolAim`), with a graze of dust and a metallic tink.
  - **Water splashback** — hose droplets now splash _directionally_, keeping part of their arriving momentum, and one in three genuinely bounces back off the page and lands again downstream.
  - **Frost shatter glint** — fracturing frozen page throws a brief crystalline twinkle over the break, so ice reads as glass catching the light rather than pale paper.
  - **Smoke turbulence** — smoke columns curl with a second, height-keyed sway frequency so neighbouring puffs shear against each other instead of swaying in step. One extra `sin` per puff, no allocations.

### Patch Changes

- [`22ce63c`](https://github.com/ParthJadhav/RageLayer/commit/22ce63ce689567ee93c1c3a2e7ee16501ee2e1e6) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Engine bug fixes: fire spread now respects the quality-scaled flame limit instead of the raw `maxFlames` option; a failed live refresh backs off and retries instead of permanently disabling scheduled refreshes (and no longer mutates the caller's `liveRefreshMs`); `spawnBugs` only plays its pop sound when a bug is actually released; tools gained an optional `reset()` hook that the engine invokes on `registerTool`, `clear()` and `dispose()`, so module-level tool state (in-flight rockets, lightning restrikes, hammer strike sites, aim smoothing, spawn debts) no longer leaks between engine instances; the performance monitor's frame sample buffer is now a proper wrap-around ring (long sample intervals no longer skew percentiles, and fps/frame counts reflect every observed frame); `dispose()` releases the damage-tool context wrapper and the opacity map's hit-test canvas backing; a `pagehide` listener restores the hidden page's visibility if the document navigates away mid-destruction; and documents taller than the 12000px capture cap now log a one-time warning instead of being silently truncated.

- [`da72ff7`](https://github.com/ParthJadhav/RageLayer/commit/da72ff72c4acde65d953f89011af04a7f436e5ca) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - React wrapper fixes and accessibility pass.

  - StrictMode safety: `engine.setTool` no longer runs inside a `setState` updater; the engine now syncs from state in an effect.
  - Keyboard shortcuts ignore typing contexts (inputs, textareas, contenteditable, IME composition) and held-down key repeats, so pressing `R` in a search box no longer repairs the page.
  - SSR safety: the component renders `null` until mounted instead of calling `createPortal(…, document.body)` during server render — no `ssr: false` workaround needed.
  - `window.__rageLayer` is now opt-in via the new `debugGlobal` prop (default off). `benchmarks/runtime.html` sets its own handle and is unaffected; pages profiled with `scripts/profile-effects.mjs` must pass `debugGlobal` to the React component.
  - The injected toolbar `<style>` is deduped (tagged `data-ragelayer-toolbar-styles`, refcounted across instances) instead of stacking one copy per mount.
  - Accessibility: engine overlay container is `aria-hidden`; toolbar gets a roving tabindex with ArrowLeft/ArrowRight/Home/End navigation and a `:focus-visible` ring; the tool hint is a persistent `aria-live="polite"` region; focus moves into the toolbar on mount and returns to the previously focused element on close; `prefers-reduced-motion` disables the toolbar rise animation and hover motion. Known limitation: the engine has no reduced-motion knob yet, so in-canvas screen shake still plays under `prefers-reduced-motion`.
  - The toolbar wraps onto multiple rows on narrow viewports instead of clipping behind a hidden horizontal scroll.

- [`d35a488`](https://github.com/ParthJadhav/RageLayer/commit/d35a488a2cb27630fea0151d0b33980a664b15c4) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Performance pass on the per-frame and page-query hot paths:

  - `OpacityMap` no longer grows without bound under sustained destruction: when a
    128px cell accumulates more than 32 wound operations they are flattened — in
    order, clipped to the cell — into a map-resolution resolved plane and their
    `Path2D`s are freed. `onPage()`/`opacityAt()` queries now walk a bounded list
    (recent wounds stay geometrically exact; only flattened history resolves at
    the opacity map's own pixel resolution), where a long flamethrower session
    used to make every query slower and retain every path ever punched.
  - The `surfaceCtx` proxies (`atopAsOver`, live-mode `teeContexts`) memoize their
    method bindings/wrappers instead of allocating a fresh bound closure on every
    property access in the decal-drawing hot path.
  - `PhysicsWorld.active` is now a cached flag settled by the body walk `step()`
    already performs (conservatively raised by `add`/`blast`/`attract`/floor
    moves) instead of re-scanning every body once per frame.
  - Flash/jet particle presence is tracked with an exact counter maintained by the
    particle lifecycle, replacing the two full particle-array scans per frame in
    the post-FX demand and bloom-strength checks.

  Measured with the CDP benchmark (headless Chrome, 2×2.5s runs per side): the
  steady-state scenarios are unchanged within run-to-run noise (engine CPU p95 —
  particles ~1.3–1.4ms, fire ~17.7–18.9ms, physics 0.9–1.1ms, mixed 1.4–1.6ms
  on both sides; physics updateMs edged down 0.45–0.50 → 0.39–0.43ms). These
  changes are about bounding cost growth under sustained real-page destruction
  (wound queries, decal proxying) rather than moving the synthetic scenario
  averages. Leak gate stays green. No visual or public API changes.

- [`78db15c`](https://github.com/ParthJadhav/RageLayer/commit/78db15cb9b12e0a85158fb5365cb88ed17dcba57) Thanks [@ParthJadhav](https://github.com/ParthJadhav)! - Code-quality sweep: truthful types, new exports, sprite-cache release, tests.

  - `captureFilter` is now truthfully typed `(node: Node) => boolean` — html-to-image
    calls the filter for every cloned node (text and comment nodes included), not just
    `HTMLElement`s. Existing element-typed callbacks keep working; docs examples now
    check `instanceof Element` before touching element-only APIs.
  - New exports from the core entry point: `downloadBlob`, `copyBlobToClipboard`,
    `snapshotFilename` (the share helpers the React toolbar uses, for hosts building
    their own toolbar) and `clearSpriteCache` (drops the shared baked-sprite atlas;
    rebuilt lazily on next use).
  - The sprite cache is now refcounted per engine: disposing the last live
    `DestroyerEngine` releases the baked sprite canvases automatically.
  - `SoundEngine.loop()` no longer creates an AudioContext from the engine's rAF loop
    while nothing is playing — audio comes up only on a real sound, inside a user
    gesture, as documented (removes Chrome's autoplay-policy warning with sound off).
  - Deduplicated polygon math (engine now uses `polygonArea2` from topology) and the
    `RAGELAYER_IGNORE_ATTR` re-export; removed a stale doc comment and a pointless
    `captureFilter` reset in `dispose()`.
  - Docs corrected: black hole debris pull is inverse-linear (matching the solver),
    `flushBugs(x, y, r)` signature, `Tool.reset` hook and the React `toolStyle` /
    `debugGlobal` props are now documented.
  - New unit tests for fracture geometry (convex hull, Voronoi area conservation,
    grid partitioning, shard budget), the performance monitor (percentiles, ring
    buffer, adaptive quality laddering) and `pickPixelRatio` boundaries.
