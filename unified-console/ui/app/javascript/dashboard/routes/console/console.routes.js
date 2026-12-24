// Unified console routes. They are mounted as children of the
// `accounts/:accountId` route so every page keeps the Chatwoot dashboard shell
// (sidebar, account switcher, upgrade handling).
//
// Feature pages are owned by their own modules (channels, AI, SkyBot pages);
// this module only wires the route table and the shared entry point.
const CONSOLE_PERMISSIONS = ['administrator', 'agent', 'custom_role'];

const consoleRoutes = [
  {
    path: 'console',
    redirect: 'console/dashboard',
  },
  {
    path: 'console/dashboard',
    name: 'console_dashboard',
    component: () => import('./pages/OverviewPage.vue'),
    meta: { permissions: CONSOLE_PERMISSIONS },
  },
  {
    path: 'console/channels',
    name: 'console_channels',
    component: () => import('./pages/ChannelsPage.vue'),
    meta: { permissions: CONSOLE_PERMISSIONS },
  },
  {
    path: 'console/help/channels',
    name: 'console_help_channels',
    component: () => import('./pages/ChannelHelpPage.vue'),
    meta: { permissions: CONSOLE_PERMISSIONS },
  },
  {
    path: 'console/agents',
    name: 'console_agents',
    component: () => import('./pages/AgentsPage.vue'),
    meta: { permissions: CONSOLE_PERMISSIONS },
  },
  {
    path: 'console/knowledge',
    name: 'console_knowledge',
    component: () => import('./pages/KnowledgePage.vue'),
    meta: { permissions: CONSOLE_PERMISSIONS },
  },
  {
    path: 'console/schedules',
    name: 'console_schedules',
    component: () => import('./pages/SchedulesPage.vue'),
    meta: { permissions: CONSOLE_PERMISSIONS },
  },
  {
    path: 'console/extensions',
    name: 'console_extensions',
    component: () => import('./pages/ExtensionsPage.vue'),
    meta: { permissions: CONSOLE_PERMISSIONS },
  },
  {
    path: 'console/ai',
    name: 'console_ai',
    component: () => import('./pages/AiPage.vue'),
    meta: { permissions: CONSOLE_PERMISSIONS },
  },
  {
    path: 'console/settings',
    name: 'console_settings',
    component: () => import('./pages/SettingsPage.vue'),
    meta: { permissions: CONSOLE_PERMISSIONS },
  },
];

export default consoleRoutes;
