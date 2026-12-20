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
});

app.on('country:selected', ({ groupId, group }) => {
  title.textContent = group.display_name || groupId;
  detail.textContent = `国家组 ${groupId} · 所有领土片区将一起抬高`;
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
