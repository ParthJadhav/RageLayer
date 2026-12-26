import DefaultTheme from "vitepress/theme";
import { h } from "vue";
import aftermath from "../../screenshots/aftermath.webp";
import "./style.css";

export default {
  extends: DefaultTheme,
  Layout: () =>
    h(DefaultTheme.Layout, null, {
      // A public URL in frontmatter would download the screenshot again on guide pages.
      // Import it so Vite gives the hero and Markdown images the same URL.
      "home-hero-image": () =>
        h("img", {
          class: "VPImage image-src",
          src: aftermath,
          alt: "A web page smashed, burned, frozen, and painted by RageLayer",
        }),
    }),
};
