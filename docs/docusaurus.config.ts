import {themes as prismThemes} from 'prism-react-renderer';
import type {Config} from '@docusaurus/types';
import type * as Preset from '@docusaurus/preset-classic';

const config: Config = {
  title: 'OpenMapX',
  tagline: 'Self-hosted maps, navigation, and transit, built on open data',
  favicon: 'img/favicon.png',

  // Improve compatibility with the upcoming Docusaurus v4.
  future: {
    v4: true,
  },

  url: 'https://docs.openmapx.org',
  baseUrl: '/',

  organizationName: 'OpenMapX',
  projectName: 'openmapx',

  onBrokenLinks: 'throw',
  onBrokenAnchors: 'throw',

  markdown: {
    mermaid: true,
    hooks: {
      onBrokenMarkdownLinks: 'throw',
    },
  },

  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },

  presets: [
    [
      'classic',
      {
        docs: {
          // Docs-only mode: serve documentation from the site root.
          routeBasePath: '/',
          sidebarPath: './sidebars.ts',
          editUrl: 'https://github.com/OpenMapX/openmapx/tree/main/docs/',
          breadcrumbs: true,
        },
        blog: false,
        theme: {
          customCss: './src/css/custom.css',
        },
      } satisfies Preset.Options,
    ],
  ],

  themes: [
    '@docusaurus/theme-mermaid',
    [
      '@easyops-cn/docusaurus-search-local',
      {
        hashed: true,
        indexBlog: false,
        docsRouteBasePath: '/',
        highlightSearchTermsOnTargetPage: true,
      },
    ],
  ],

  themeConfig: {
    image: 'img/openmapx-logo.png',
    colorMode: {
      respectPrefersColorScheme: true,
    },
    navbar: {
      title: 'OpenMapX',
      logo: {
        alt: 'OpenMapX',
        src: 'img/openmapx-logo.png',
      },
      items: [
        {
          to: '/overview/using-openmapx',
          label: 'Use the map',
          position: 'left',
        },
        {
          to: '/install/getting-started',
          label: 'Install',
          position: 'left',
        },
        {
          to: '/guides/integration-directory',
          label: 'Integrations',
          position: 'left',
        },
        {
          to: '/administration/admin-panel',
          label: 'Admin',
          position: 'left',
        },
        {
          to: '/developer/development-setup',
          label: 'Develop',
          position: 'left',
        },
        {
          href: 'https://github.com/OpenMapX/openmapx',
          label: 'GitHub',
          position: 'right',
        },
      ],
    },
    footer: {
      style: 'light',
      links: [
        {
          title: 'OpenMapX',
          items: [
            {label: 'Home', href: 'https://openmapx.org'},
            {label: 'Open the map', href: 'https://openmapx.com'},
            {label: 'Roadmap', href: 'https://openmapx.org/roadmap'},
          ],
        },
        {
          title: 'Project',
          items: [
            {label: 'GitHub', href: 'https://github.com/OpenMapX/openmapx'},
            {label: 'Ask a question', href: 'https://github.com/OpenMapX/openmapx/discussions'},
            {label: 'Issues', href: 'https://github.com/OpenMapX/openmapx/issues'},
          ],
        },
        {
          title: 'Legal',
          items: [
            {label: 'Privacy Policy', href: 'https://openmapx.org/privacy-policy'},
            {label: 'Terms', href: 'https://openmapx.org/terms'},
            {label: 'Legal Notice', href: 'https://openmapx.org/imprint'},
          ],
        },
      ],
      copyright: `Copyright © ${new Date().getFullYear()} OpenMapX`,
    },
    prism: {
      // Maintain at least 4.5:1 contrast for commands, flags and comments.
      theme: {
        plain: prismThemes.github.plain,
        styles: [
          {
            types: ['comment', 'prolog', 'doctype', 'cdata'],
            style: {color: '#5c646d', fontStyle: 'italic'},
          },
          {types: ['string', 'attr-value'], style: {color: '#a41556'}},
          {
            types: [
              'entity',
              'url',
              'symbol',
              'number',
              'boolean',
              'variable',
              'constant',
              'property',
              'regex',
              'inserted',
            ],
            style: {color: '#086961'},
          },
          {types: ['atrule', 'keyword', 'attr-name', 'selector'], style: {color: '#075ba0'}},
          {types: ['function', 'deleted', 'tag'], style: {color: '#b3293b'}},
          {types: ['function-variable'], style: {color: '#6f42c1'}},
        ],
      },
      darkTheme: {
        ...prismThemes.dracula,
        styles: [
          ...prismThemes.dracula.styles,
          {types: ['comment'], style: {color: '#a4b2d8'}},
          {types: ['deleted'], style: {color: '#ff8585'}},
        ],
      },
      additionalLanguages: ['bash', 'json', 'yaml', 'sql', 'diff', 'nginx', 'docker'],
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
