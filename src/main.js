import './styles.css';
import { GlobeApp } from './core/GlobeApp.js';

const container = document.querySelector('#globe');
const loading = document.querySelector('#loading');
const title = document.querySelector('#selection-title');
const detail = document.querySelector('#selection-detail');
const resetButton = document.querySelector('#reset-view');
const rotationButton = document.querySelector('#toggle-rotation');

const app = new GlobeApp(container);

app.on('ready', () => {
  loading.classList.add('hidden');
  detail.textContent = '点击国家或服务器开始探索';
  const requestedSelection = new URLSearchParams(window.location.search).get('select');
  if (requestedSelection) {
    // Keep the query hook useful for deterministic visual checks and deep links.
    // The normal pointer interaction remains unchanged.
    app.selectCountry(requestedSelection, { source: 'url', cameraDuration: 0, duration: 0 });
  }
});

app.on('country:selected', ({ groupId, group }) => {
  title.textContent = group.display_name || groupId;
  detail.textContent = `国家组 ${groupId} · 边界投影与特色粒子已显示`;
});

app.on('server:focused', ({ server }) => {
  title.textContent = server.name;
  detail.textContent = `${server.territory_name} · ${server.status}`;
});

app.on('view:reset', () => {
  title.textContent = '全球';
  detail.textContent = '点击国家或服务器开始探索';
});

app.on('rotation:changed', ({ enabled }) => {
  rotationButton.textContent = enabled ? '暂停自转' : '继续自转';
});

resetButton.addEventListener('click', () => app.resetView());
rotationButton.addEventListener('click', () => {
  const enabled = !app.rotationEnabled;
  app.setRotationEnabled(enabled);
  rotationButton.textContent = enabled ? '暂停自转' : '继续自转';
});

app.load().catch(error => {
  console.error(error);
  loading.textContent = '地球资源加载失败，请检查本地服务和 Draco 解码器网络连接';
});

window.earthGlobe = app;
