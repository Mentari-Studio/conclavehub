import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://docs.conclavehub.com',
  integrations: [
    starlight({
      title: 'ConclaveHub',
      description: 'Documentation for ConclaveHub — self-hosted multi-agent workspace for AI coding teams.',
      logo: {
        src: './src/assets/logo.png',
        alt: 'ConclaveHub',
      },
      favicon: '/favicon.png',
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/Mentari-Studio/conclavehub',
        },
      ],
      editLink: {
        baseUrl: 'https://github.com/Mentari-Studio/conclavehub/edit/main/docs-site/',
      },
      customCss: ['./src/styles/custom.css'],
      head: [
        {
          tag: 'link',
          attrs: { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
        },
        {
          tag: 'link',
          attrs: { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'stylesheet',
            href: 'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:wght@600;700&family=DM+Sans:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap',
          },
        },
        {
          tag: 'meta',
          attrs: { property: 'og:site_name', content: 'ConclaveHub Docs' },
        },
      ],
      sidebar: [
        {
          label: 'Get Started',
          items: [
            { label: 'Quick Start', slug: 'get-started/quickstart' },
            { label: 'First Five Minutes', slug: 'get-started/first-five-minutes' },
          ],
        },
        {
          label: 'Installation',
          items: [
            { label: 'Desktop App', slug: 'installation/desktop' },
            { label: 'Android App', slug: 'installation/android' },
            { label: 'Self-Host & Docker', slug: 'installation/self-host' },
          ],
        },
        {
          label: 'Core Guides',
          items: [
            { label: 'Chat, Tasks & Meetings', slug: 'guides/chat-tasks-meetings' },
            { label: 'Models & Coding CLIs', slug: 'guides/models-and-clis' },
            { label: 'Remote Access', slug: 'guides/remote-access' },
            { label: 'Messaging & Mobile', slug: 'guides/messaging-and-mobile' },
          ],
        },
        {
          label: 'Pro & Teams',
          items: [
            { label: 'Overview & Activation', slug: 'pro/overview' },
            { label: 'Team, SSO & Backups', slug: 'pro/team-and-auth' },
          ],
        },
        {
          label: 'Advanced & Reference',
          items: [
            { label: 'CLI Reference', slug: 'reference/cli' },
            { label: 'Environment Variables', slug: 'reference/environment-variables' },
            { label: 'MCP & IDE Bridges', slug: 'reference/mcp-and-ides' },
            { label: 'Automations & Worktrees', slug: 'reference/automations-and-worktrees' },
            { label: 'API, Security & Troubleshooting', slug: 'reference/api-and-security' },
          ],
        },
      ],
    }),
  ],
});
