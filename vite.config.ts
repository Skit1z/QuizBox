import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import Components from 'unplugin-vue-components/vite'
import { VantResolver } from 'unplugin-vue-components/resolvers'
import { VitePWA } from 'vite-plugin-pwa'
import { fileURLToPath, URL } from 'node:url'
import { nodePolyfills } from 'vite-plugin-node-polyfills'

// 构建时刻版本号：yyyy-mm-dd hh-mm 格式，供 UI 显示
const buildDate = new Date()
const buildDateParts = Object.fromEntries(
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
    .formatToParts(buildDate)
    .map(({ type, value }) => [type, value]),
)
const buildVersion = `${buildDateParts.year}-${buildDateParts.month}-${buildDateParts.day} ${buildDateParts.hour}-${buildDateParts.minute}`

// https://vite.dev/config/
export default defineConfig({
  define: {
    // 构建期注入版本号（构建时刻），供 UI 显示
    __APP_VERSION__: JSON.stringify(buildVersion),
  },
  plugins: [
    vue(),
    nodePolyfills({
      include: ['buffer', 'stream', 'path', 'util'],
      globals: {
        Buffer: true,
        process: true,
      },
    }),
    Components({
      resolvers: [VantResolver()],
    }),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: [
        'favicon.svg',
        'app-icons/180x180.png',
        'app-icons/192x192.png',
        'app-icons/512x512.png',
      ],
      manifest: {
        name: '题盒 · QuizBox',
        short_name: '题盒',
        description: '主观题与客观题刷题应用',
        start_url: '/',
        display: 'standalone',
        background_color: '#f5f6f8',
        theme_color: '#4f6bed',
        icons: [
          {
            src: '/app-icons/192x192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any maskable',
          },
          {
            src: '/app-icons/512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
          {
            src: '/favicon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        // 不缓存 IndexedDB 相关的运行时；缓存静态资源
        globPatterns: ['**/*.{js,css,html,svg,png,ico,woff,woff2}'],
        // AI 请求不走缓存
        navigateFallbackDenylist: [/^\/api\//],
        // 新版本激活后立即清掉旧预缓存，避免旧资源残留
        cleanupOutdatedCaches: true,
        // 新 SW 跳过 waiting 直接接管 + 立即控制所有页面（配合 autoUpdate 自动刷新）
        skipWaiting: true,
        clientsClaim: true,
      },
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    rollupOptions: {
      output: {
        // mammoth（.docx 解析）体积大，把它的几个重依赖拆成独立 vendor 块。
        // 这些库仅被懒加载的 docx-parser 引用，拆分后各块仍按需加载、单块不再超 500KB。
        // Vite 8(rolldown)不再支持 manualChunks 对象简写，改用函数形式。
        manualChunks(id: string) {
          if (id.includes('node_modules/jszip')) return 'vendor-jszip'
          if (id.includes('node_modules/@xmldom/xmldom')) return 'vendor-xmldom'
        },
      },
    },
  },
  server: {
    // 不再 host:true 暴露局域网：默认仅本机访问，开发服务器不经意暴露时服务同源凭据面
    port: 5173,
  },
})
