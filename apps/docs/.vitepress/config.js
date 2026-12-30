export default {
  title: "shelf.nu Documentation",
  description: "Open source asset management platform documentation",
  base: "/",

  // Clean URLs (remove .html extension)
  cleanUrls: true,

  // Favicon
  head: [["link", { rel: "icon", href: "/favicon.ico" }]],

  // Markdown configuration
  markdown: {
    // Line numbers in code blocks
    lineNumbers: true,
    // Configure languages for syntax highlighting
    languages: [
      "js",
      "ts",
      "json",
      "bash",
      "shell",
      "yaml",
      "sql",
      "html",
      "css",
      "tsx",
      "jsx",
    ],
  },

  themeConfig: {
    // Logo in navigation bar
    logo: "/shelf-logo.png",

    // Alternative: Logo with different sizes
    // logo: {
    //   light: '/shelf-logo-light.png',
    //   dark: '/shelf-logo-dark.png'
    // },

    // Search configuration to handle duplicates
    search: {
      provider: "local",
    },

    // Navigation bar
    nav: [
      { text: "Home", link: "/" },
      { text: "Docs", link: "/local-development" },
      { text: "Contributing", link: "/contributing" },
      {
        text: "Links",
        items: [
          { text: "GitHub", link: "https://github.com/Shelf-nu/shelf.nu" },
          { text: "Discord", link: "https://discord.gg/gdPMsSzqCS" },
          { text: "Website", link: "https://shelf.nu" },
          {
            text: "Knowledge base",
            link: "https://www.shelf.nu/knowledge-base",
          },
        ],
      },
    ],

    // Sidebar navigation
    sidebar: [
      {
        text: "🚀 Getting Started",
        collapsed: false,
        items: [
          { text: "Supabase Setup", link: "/supabase-setup" },
          { text: "Local Development", link: "/local-development" },
          { text: "Deployment", link: "/deployment" },
          { text: "Docker Setup", link: "/docker" },
          {
            text: "Multi-factor authentication",
            link: "/multi-factor-authentication",
          },
        ],
      },
      {
        text: "⬆️ Upgrade Guides",
        collapsed: false,
        items: [
          {
            text: "Supabase API keys",
            link: "/upgrading/supabase-api-keys",
          },
        ],
      },
      {
        text: "⚙️ Configuration",
        collapsed: true,
        items: [
          { text: "App Configuration", link: "/app-configuration" },
          {
            text: "Tracking & Analytics Scripts",
            link: "/tracking-scripts",
          },
          { text: "URL Shortener", link: "/url-shortener" },
          { text: "Toast Notifications", link: "/notifications" },
        ],
      },
      {
        text: "🗄️ Database",
        collapsed: true,
        items: [
          { text: "Database Triggers", link: "/database-triggers" },
          {
            text: "Protected Indexes and Foreign Keys",
            link: "/protected-indexes",
          },
          { text: "Real Database Tests", link: "/real-database-tests" },
        ],
      },
      {
        text: "🛠️ Development",
        collapsed: true,
        items: [
          { text: "Accessibility Guidelines", link: "/accessibility" },
          { text: "Error Handling", link: "/handling-errors" },
          { text: "Select All Pattern", link: "/select-all-pattern" },
          { text: "Utility Hooks", link: "/hooks" },
          { text: "Roles & Permissions", link: "/roles-and-permissions" },
          { text: "Mentions & Notifications", link: "/mentions" },
          { text: "Out of Service", link: "/out-of-service" },
          {
            text: "Scanner Drawer Development",
            link: "/scanner-drawer-development",
          },
          {
            text: "Barcode Types Guide",
            link: "/barcode-types-development-guide",
          },
          {
            text: "Booking conflict handling",
            link: "/booking-conflict-queries",
          },
          {
            text: "Booking source locations",
            link: "/booking-source-locations",
          },
        ],
      },
      {
        text: "🤖 Coding with Claude",
        collapsed: true,
        items: [
          { text: "Browser Testing", link: "/browser-testing" },
          { text: "Security Review Agent", link: "/security-review-agent" },
          { text: "Watchdog", link: "/watchdog" },
          { text: "PR Review", link: "/pr-review" },
        ],
      },
      {
        text: "📊 Advanced Features",
        collapsed: true,
        items: [
          {
            text: "Asset Import (CSV)",
            link: "/asset-import",
          },
          {
            text: "Import Column Mapping",
            link: "/import-column-mapping",
          },
          {
            text: "Advanced Asset Index",
            link: "/advanced-index/",
          },
          {
            text: "Filtering Guide",
            link: "/advanced-index/advanced-filtering-guide",
          },
          {
            text: "Sorting Guide",
            link: "/advanced-index/advanced-sorting-guide",
          },
          {
            text: "Natural Sorting",
            link: "/advanced-index/natural-sorting-explanation",
          },
          {
            text: "Index Settings",
            link: "/advanced-index/asset-index-settings",
          },
        ],
      },
      {
        text: "👥 Client Guides",
        collapsed: true,
        items: [
          {
            text: "Single Sign-On Setup",
            link: "/sso/",
          },
          {
            text: "Google Workspace",
            link: "/sso/providers/google-workspace",
          },
          {
            text: "Microsoft Entra",
            link: "/sso/providers/microsoft-entra",
          },
          {
            text: "Shibboleth",
            link: "/sso/providers/shibboleth",
          },
          {
            text: "Okta",
            link: "/sso/providers/okta",
          },
        ],
      },
      {
        text: "📋 Project Info",
        collapsed: false,
        items: [
          { text: "Contributing Guide", link: "/contributing" },
          { text: "Code of Conduct", link: "/code-of-conduct" },
          { text: "License", link: "/license" },
        ],
      },
    ],

    // Social links in top nav
    socialLinks: [
      { icon: "github", link: "https://github.com/Shelf-nu/shelf.nu" },
      { icon: "discord", link: "https://discord.gg/gdPMsSzqCS" },
    ],

    // Edit this page link
    editLink: {
      // The contributing page only includes the root CONTRIBUTING.md, so its
      // edit link points at that file instead of the include stub.
      pattern: ({ filePath }) =>
        filePath === "contributing.md"
          ? "https://github.com/Shelf-nu/shelf.nu/edit/main/CONTRIBUTING.md"
          : `https://github.com/Shelf-nu/shelf.nu/edit/main/apps/docs/${filePath}`,
      text: "Edit this page on GitHub",
    },

    // Footer
    footer: {
      message: "Released under the AGPL-3.0 License.",
      copyright: "Copyright © 2025 Shelf Asset Management Inc.",
    },
  },
};
