const dayjs = require("dayjs");
const markdownIt = require("markdown-it");
const markdownItAnchor = require("markdown-it-anchor");
const syntaxHighlight = require("@11ty/eleventy-plugin-syntaxhighlight");
const njkFilters = require("nunjucks/src/filters");
const { parseHTML } = require("linkedom");
const {
  getImageMetadata,
  modifyImageURL,
  getCloudinaryURL,
} = require("./images");

const META_DESCRIPTION_LENGTH = 160; // https://moz.com/learn/seo/meta-description

module.exports = function (eleventyConfig) {
  // set IDs to headings
  eleventyConfig.setLibrary(
    "md",
    markdownIt({ html: true }).use(markdownItAnchor, {
      permalink: markdownItAnchor.permalink.headerLink(),
    }),
  );

  eleventyConfig.addWatchTarget("./src/styles/");

  eleventyConfig.addPassthroughCopy("admin");

  eleventyConfig.addPassthroughCopy({ "assets/favicon.ico": "/favicon.ico" });

  eleventyConfig.addPlugin(syntaxHighlight, {
    templateFormats: ["md"],
  });

  eleventyConfig.addNunjucksFilter("postDate", function (dateString) {
    return dayjs(dateString).format("MMM D, YYYY");
  });

  eleventyConfig.addNunjucksFilter(
    "cloudinary",
    function (imageURL, transformation) {
      return getCloudinaryURL(imageURL, transformation);
    }
  );

  // https://w3collective.com/calculate-reading-time-javascript/
  eleventyConfig.addNunjucksFilter("readingTime", function (content) {
    const wpm = 225;
    const words = content.trim().split(/\s+/).length;

    return Math.ceil(words / wpm);
  });

  eleventyConfig.addNunjucksFilter("metaDescription", function (content) {
    if (content) {
      let paragraphContent = content.split("<p>");

      // get the first paragraph element that is not empty or an HTML tag
      paragraphContent = paragraphContent.find(
        (item) => item.trim() !== "" && item[0] !== "<",
      );

      // convert array to string
      paragraphContent = paragraphContent
        ? njkFilters.string(paragraphContent)
        : null;

      // convert any anchor elements to text
      paragraphContent = paragraphContent
        ? njkFilters.striptags(paragraphContent)
        : null;

      // limit description length per SEO guidelines
      paragraphContent = paragraphContent
        ? njkFilters.truncate(paragraphContent, META_DESCRIPTION_LENGTH)
        : null;

      return paragraphContent;
    }

    return null;
  });

  // https://github.com/11ty/eleventy/issues/1284#issuecomment-1026679407
  eleventyConfig.addCollection("postsByYear", (collection) => {
    const posts = collection.getFilteredByTag("post").reverse();
    const years = posts.map((post) => post.date.getFullYear());
    const uniqueYears = [...new Set(years)];

    const postsByYear = uniqueYears.reduce((prev, year) => {
      const filteredPosts = posts.filter(
        (post) => post.date.getFullYear() === year,
      );

      return [...prev, [year, filteredPosts]];
    }, []);

    return postsByYear;
  });

  eleventyConfig.addTransform("transformImages", async (content, outPath) => {
    if (outPath && outPath.endsWith(".html")) {
      let { document } = parseHTML(content);
      const images = [
        ...document.querySelectorAll(".post-content img, .post-hero img"),
      ];
      const contentImages = [
        ...document.querySelectorAll(".post-content img"),
      ];

      // Decorate each image with dimensions, LQIP, and loading hints.
      const imagePromises = images.map(async (img) => {
        const src = img.getAttribute("src") || "";
        const isHero = Boolean(img.closest(".post-hero"));
        const metadata = await getImageMetadata(src);

        if (isHero) {
          img.setAttribute("loading", "eager");
          img.setAttribute("decoding", "async");
          img.setAttribute("fetchpriority", "high");
        }

        if (metadata && metadata.lqip && metadata.width && metadata.height) {
          const lqipFormat = (
            metadata.lqipFormat ||
            metadata.original?.format ||
            "jpeg"
          ).toLowerCase();

          if (!isHero) {
            img.setAttribute("loading", "lazy");
            img.setAttribute("decoding", "async");
          }
          img.setAttribute("class", "with-placeholder");
          img.setAttribute("width", metadata.width);
          img.setAttribute("height", metadata.height);
          img.setAttribute(
            "src",
            modifyImageURL(src, metadata.width, metadata.height),
          );
          img.setAttribute(
            "style",
            `aspect-ratio: ${
              metadata.width / metadata.height
            };background-image: url('data:image/${lqipFormat};base64,${
              metadata.lqip
            }');`,
          );
        }
      });

      // Wait for all image processing tasks to complete
      await Promise.all(imagePromises);

      // Turn body images with a Markdown title into the same
      // image-plus-caption layout used by the post hero. The title is also
      // used as the image alt text since the CMS image block no longer has a
      // separate alt field.
      contentImages.forEach((img) => {
        const caption = img.getAttribute("title")?.trim() || "";

        img.setAttribute("alt", caption);

        if (!caption || img.closest("figure")) {
          return;
        }

        const paragraph = img.closest("p");
        const link =
          img.parentElement?.tagName === "A" ? img.parentElement : null;
        const imageContainer =
          link && link.childNodes.length === 1 ? link : img;
        const isStandaloneParagraph =
          paragraph &&
          [...paragraph.childNodes].every(
            (node) =>
              node === imageContainer ||
              (node.nodeType === 3 && !node.textContent.trim()),
          );

        // Only standalone images can become valid figures.
        if (paragraph && !isStandaloneParagraph) {
          return;
        }

        const figure = document.createElement("figure");
        const figcaption = document.createElement("figcaption");

        img.removeAttribute("title");
        figcaption.textContent = caption;
        imageContainer.replaceWith(figure);
        figure.appendChild(imageContainer);
        figure.appendChild(figcaption);

        if (isStandaloneParagraph) {
          paragraph.replaceWith(figure);
        }
      });

      // Return the modified HTML content
      return `${document.documentElement.outerHTML}`;
    }

    // Return the original HTML content if the file is not a blog post
    return content;
  });

  return {
    dir: {
      input: "src",
      output: "dist",
    },
  };
};
