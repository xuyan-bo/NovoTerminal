import { getProtocol } from '@/src/protocols';

export const AUTH_LIMITS = { user: 256, pass: 8192 };

// 资产类型（界面文案旧称「资产图标」）— win/mac/linux 是操作系统，router/nas/firewall 是操作系统那一维失效的设备类别
const ASSET_SVG = {
  win: `<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><path d="M426.285714 574.857143v372l-389.714285-53.714286v-318.285714h389.714285z m0-424.571429v376.571429H36.571429V204z m561.142857 424.571429v449.142857l-518.285714-71.428571v-377.714286h518.285714z m0-501.714286v453.714286H469.142857V144.571429z" fill="#1296db"></path></svg>`,
  mac: `<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><path d="M905.714286 694.285714q-22.285714 71.428571-70.285715 142.857143-73.714286 112-146.857142 112-28 0-80-18.285714-49.142857-18.285714-86.285715-18.285714-34.857143 0-81.142857 18.857142-46.285714 19.428571-75.428571 19.428572-86.857143 0-172-148-84-149.142857-84-287.428572 0-130.285714 64.571428-213.714285 64-82.285714 162.285715-82.285715 41.142857 0 101.142857 17.142858 59.428571 17.142857 78.857143 17.142857 25.714286 0 81.714285-19.428572 58.285714-19.428571 98.857143-19.428571 68 0 121.714286 37.142857 29.714286 20.571429 59.428571 57.142857-45.142857 38.285714-65.142857 67.428572-37.142857 53.714286-37.142857 118.285714 0 70.857143 39.428571 127.428571t90.285715 72zM690.857143 24q0 34.857143-16.571429 77.714286-17.142857 42.857143-53.142857 78.857143-30.857143 30.857143-61.714286 41.142857-21.142857 6.285714-59.428571 9.714285 1.714286-85.142857 44.571429-146.857142 42.285714-61.142857 142.857142-84.571429 0.571429 1.714286 1.428572 6.285714t1.428571 6.285715q0 2.285714 0.285715 5.714285t0.285714 5.714286z" fill="currentColor"></path></svg>`,
  linux: `<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><path d="M525.2 198.3c-8.6 5.6-15.2 13.8-18.9 23.4-3.8 12.4-3.2 25.6 1.5 37.7 3.9 12.7 11.7 23.8 22.2 31.8 5.4 3.8 11.6 6.2 18.2 7 6.6 0.8 13.2-0.3 19.1-3.3 7-3.9 12.6-10 15.9-17.3 3.2-7.4 5-15.3 5.2-23.3 0.7-10.2-0.6-20.4-3.8-30.1-3.5-10.6-10.3-19.7-19.5-25.9-4.7-3-9.9-5-15.4-5.8-5.5-0.8-11.1-0.2-16.3 1.8-2.9 1.2-5.7 2.7-8.3 4.5" fill="#FFFFFF"></path><path d="M810.2 606.5c-5.1-28.3-13.1-56-23.8-82.6-7.3-19.8-17.2-38.6-29.5-55.8-12.4-16.5-28.1-30.4-40.2-47.1-6.4-8.7-11.8-18.4-18.5-26.9-2.7-5.6-5.3-11.2-7.9-16.8-8-17.5-15.3-35.4-24.8-52-1.5-2.6-3.1-5.2-4.6-7.7-1.2-16-2.9-32-3.8-48 0.7-32.1-2-64.3-8.1-95.9-4.2-15.1-10.6-29.6-19-42.8-9.8-15.6-22.4-29.2-37.2-40.1-24.1-17.1-52.9-26.3-82.4-26.4-21.7-0.5-43.2 4.4-62.5 14.4-20.3 11.1-36.7 28.2-47 48.9-9.6 20.9-14.7 43.5-15 66.5-0.8 22.6 1.3 45 2.2 67.6 0.9 23.4 0.4 46.9 2.3 70.3 0.6 7.5 1.5 15 1.5 22.6 0 3.8-0.2 7.6-0.3 11.3l-0.3 0.8c-10.2 17.3-21.5 34-33.8 49.9-8.6 10.9-17.2 21.7-25.9 32.4-11.3 12.7-20.9 26.8-28.5 42-5.1 13.2-9.2 26.8-12.4 40.6l-0.3 1.1c-4.8 15.9-10.8 31.3-18 46.2-0.7 1.4-1.4 2.9-2 4.2-4.3 8.9-8.8 17.8-13.5 26.5l-5.4 10.1c-3.4 6.1-6.4 12.4-9 18.8-1.5 3.9-2.7 7.9-3.4 12-1.3 8.7-0.7 17.5 1.6 25.9 0.5 2.1 1.2 4.2 1.9 6.3 2.2 6.2 4.8 12.3 7.9 18.1 1.4 2.7 2.9 5.3 4.3 8l1.3 1.9c1.4 2.5 2.9 5 4.4 7.4l0.2 0.3c1.7 2.8 3.6 5.5 5.4 8.2l0.3 0.4c1.9 2.6 3.8 5.3 5.8 7.9 7.4 28.9 21 55.8 39.7 79-2.9 5.1-5.5 10.1-8.4 15.1-10.2 14.8-18.6 30.7-25.1 47.4-2.7 8.6-3.4 17.7-1.9 26.6 1.4 9 6 17.1 13 23 4.7 3.6 10.1 6.1 15.8 7.3 5.7 1.2 11.6 1.8 17.5 1.5 22.2-1.7 44.2-6.1 65.4-12.9 12.8-3.4 25.6-6.4 38.6-9 13.5-3.1 27.2-5 41-5.6 3.4 0.1 6.8-0.1 10.1-0.3 9.4 1 18.8 1.4 28.3 1l3.5-0.2c2.4 0.3 4.9 0.4 7.4 0.6 16.6 0.9 33.1 2.6 49.5 5.1 14.4 2.2 28.8 5 43 8.5 21.9 6.6 44.4 11 67.3 12.9 6 0.3 12-0.2 18-1.4 5.9-1.2 11.5-3.8 16.3-7.4 7-5.8 11.6-13.9 13.1-22.9 1.5-8.9 0.8-18-1.9-26.6-6.6-16.7-15.1-32.6-25.5-47.3-3.6-6.1-7-12.4-10.6-18.5 15.5-17.3 29.2-36.3 40.7-56.5 7 0.4 13.9-0.4 20.6-2.6 17.5-5.9 32.7-17.3 43.3-32.5 3.2-4.5 5.7-9.5 7.2-14.8 6.9-10.7 11.6-22.7 13.8-35.3 3.2-20.8 2.7-42.1-1.5-62.7h-0.2z m0 0" fill="#020204"></path><path d="M425.6 323.2c-3.1 4-5.3 8.7-6.4 13.6-1.1 4.9-1.8 10-1.9 15 0.3 10.1-0.5 20.2-2.5 30.1-3.5 10.3-8.8 19.8-15.6 28.3-11.7 14.7-20.9 31.2-27.2 48.8-3.2 10.9-4.3 22.3-3.1 33.7-12.1 17.9-22.6 36.9-31.3 56.7-13.4 29.9-22 61.8-25.5 94.4-4.3 40.1 1.6 80.6 17 117.8 11.3 26.8 28.5 50.8 50.3 70.1 11.2 9.7 23.5 17.9 36.7 24.4 46.7 22.8 101.4 22.3 147.6-1.4 23.1-13.5 44.2-30.2 62.6-49.5 11.9-10.8 22.5-22.9 31.8-36.1 15.5-26.9 24.6-57.1 26.5-88.1 9.6-53.6 3.7-108.8-16.9-159.2-8.1-16.8-18.8-32.2-31.8-45.6a252.5 252.5 0 0 0-20.2-68c-7.2-15.5-15.9-30.3-22.6-46.2-2.7-6.5-5.1-13.1-8.1-19.4-2.9-6.4-6.9-12.3-11.8-17.3-5.3-4.9-11.6-8.6-18.5-10.7-6.9-2.2-14-3.4-21.2-3.6-14.4-0.7-28.9 1.1-43.1 0.6-11.5-0.5-22.8-2.5-34.3-1.8-5.7 0.3-11.4 1.4-16.7 3.5-5.4 2.1-10.1 5.5-13.8 10m4.6-125.1c-5.4 0.4-10.5 2.7-14.4 6.4-3.9 3.7-6.8 8.4-8.4 13.5-2.7 10.4-3.4 21.3-1.9 32 0.2 9.7 1.9 19.4 5.1 28.6 1.8 4.5 4.4 8.7 7.8 12.2 3.4 3.5 7.7 6.1 12.4 7.3 4.5 1.1 9.2 0.9 13.5-0.5 4.3-1.4 8.3-3.8 11.5-7 4.7-4.8 8.1-10.7 9.8-17.1 1.7-6.4 2.5-13.1 2.3-19.8 0-8.3-1.3-16.6-3.8-24.6s-6.8-15.3-12.6-21.4c-2.8-2.9-6-5.4-9.6-7.2-3.7-1.7-7.7-2.6-11.7-2.4m95 0c-8.6 5.6-15.2 13.8-18.9 23.4-3.8 12.4-3.2 25.6 1.5 37.7 3.9 12.7 11.7 23.8 22.2 31.8 5.4 3.8 11.6 6.2 18.2 7 6.6 0.8 13.2-0.3 19.1-3.3 7-3.9 12.6-10 15.9-17.3 3.2-7.4 5-15.3 5.2-23.3 0.7-10.2-0.6-20.4-3.8-30.1-3.5-10.6-10.3-19.7-19.5-25.9-4.7-3-9.9-5-15.4-5.8-5.5-0.8-11.1-0.2-16.3 1.8-2.9 1.2-5.7 2.7-8.3 4.5" fill="#FFFFFF"></path><path d="M544.5 223.6c-3.2 0.2-6.2 1.2-8.9 2.9s-5 4-6.8 6.6c-3.4 5.3-5.3 11.5-5.4 17.9-0.3 4.7 0.4 9.5 1.9 14s4.3 8.5 7.9 11.5c3.8 3.1 8.4 4.9 13.3 5.2 4.9 0.2 9.7-1.1 13.7-3.9 3.2-2.3 5.8-5.2 7.6-8.7 1.8-3.4 2.9-7.2 3.4-11 1-6.8-0.2-13.8-3.2-19.9-3.1-6.2-8.4-10.9-14.8-13.4-2.8-1.1-5.7-1.5-8.7-1.4" fill="#020204"></path><path d="M430.2 198.3c-5.4 0.4-10.5 2.7-14.4 6.4-3.9 3.7-6.8 8.4-8.4 13.5-2.7 10.4-3.4 21.3-1.9 32 0.2 9.7 1.9 19.4 5.1 28.6 1.8 4.6 4.4 8.7 7.8 12.2 3.4 3.5 7.7 6.1 12.4 7.3 4.5 1.1 9.2 0.9 13.5-0.5 4.3-1.4 8.3-3.8 11.5-7 4.7-4.8 8.1-10.7 9.8-17.1 1.7-6.4 2.5-13.1 2.3-19.8 0-8.3-1.3-16.6-3.8-24.6s-6.8-15.3-12.6-21.4c-2.8-2.9-6-5.4-9.6-7.2-3.7-1.7-7.7-2.6-11.7-2.4" fill="#FFFFFF"></path><path d="M417.3 242.8c-1.3 6.7-1 13.7 1.1 20.2 1.6 4.3 4 8.2 7.2 11.5 2 2.2 4.3 4.1 7 5.4 2.7 1.4 5.7 1.8 8.7 1.1 2.7-0.7 5-2.3 6.7-4.5 1.7-2.2 2.9-4.7 3.7-7.3 2.3-7.8 2.1-16.1-0.4-23.9-1.6-5.7-4.7-10.9-9.1-14.8-2.1-1.8-4.7-3.2-7.4-3.9-2.8-0.7-5.7-0.5-8.4 0.7-2.8 1.4-5.1 3.7-6.5 6.5-1.4 2.8-2.3 5.8-2.7 8.9" fill="#020204"></path><path d="M404.6 326.9c0.2 0.9 0.5 1.8 1 2.5 0.9 1.4 2 2.5 3.4 3.4 1.3 0.9 2.6 1.7 3.9 2.5 6.9 4.7 13 10.5 17.9 17.3 6 9.4 13.5 17.8 22 25 6.5 4.5 14.1 7.2 22 7.9 9.2 0.7 18.5-0.4 27.4-3.2 8.2-2.4 16.1-5.8 23.5-10.3 12.7-10.2 26.3-19.2 40.7-26.7 3.4-1.2 6.8-2.1 10-3.6 3.3-1.4 6.1-3.8 7.8-7 1.1-3.2 1.8-6.6 1.9-10 0.5-3.6 1.7-7.1 2.3-10.7 0.8-3.6 0.5-7.3-0.8-10.8-1.4-2.7-3.6-4.9-6.3-6.3-2.7-1.3-5.7-2.1-8.7-2.2-6.1 0.2-12.1 0.8-18 1.8-8 0.7-16-0.3-24 0-9.9 0.3-19.8 2.5-29.8 2.9-11.4 0.6-22.7-1.2-34.1-1.7-4.9-0.3-9.9-0.1-14.8 0.7-4.9 0.7-9.6 2.5-13.7 5.3-3.8 3-7.3 6.2-10.7 9.6-1.8 1.6-3.8 3-5.9 4.1-2.2 1.1-4.5 1.7-7 1.6-1.2-0.2-2.5-0.2-3.7 0-0.7 0.3-1.4 0.7-1.9 1.2l-1.5 1.8c-1 1.5-1.9 3.1-2.6 4.7" fill="#D99A03"></path><path d="M429.7 301.7c-4 2.4-7.9 5-11.8 7.7-2.1 1.3-3.8 3-5.1 5.1-0.7 1.6-1 3.3-0.9 5 0.1 1.7 0.1 3.4 0 5.1-0.1 1.1-0.5 2.3-0.5 3.5 0 0.6 0 1.2 0.2 1.7 0.2 0.6 0.4 1.1 0.8 1.5 0.5 0.5 1.2 0.9 2 1.1 0.7 0.2 1.5 0.3 2.3 0.5 3.5 1 6.7 2.9 9.3 5.4 2.7 2.4 5.1 5.2 8 7.5 8 6 17.7 9.1 27.6 9 9.9-0.2 19.7-1.6 29.2-4.1 7.5-1.6 14.9-3.6 22.1-6.1 11.2-4.2 21.5-10.3 30.4-18.2 3.9-3.8 8-7.2 12.4-10.3 4-2.5 8.7-4.2 12.7-6.6 0.4-0.2 0.7-0.5 1.1-0.7 0.3-0.3 0.6-0.6 0.8-1 0.3-0.7 0.3-1.5 0-2.2-0.2-0.7-0.5-1.3-0.9-1.8-0.5-0.6-1.1-1.2-1.7-1.7-4.6-3.4-10.1-5.3-15.8-5.5-5.8-0.4-11.3 0-16.9-1.1-5.2-1.1-10.3-2.6-15.3-4.4-5.3-1.7-10.7-3-16.3-3.9-13-2.1-26.2-1.8-39.1 1-12.1 2.7-23.8 7.3-34.6 13.5" fill="#604405"></path><path d="M428.4 288.1c-5.8 3.9-11 8.7-15.5 14.1-2.6 3-4.7 6.5-6.1 10.3-0.9 3-1.5 6.1-2 9.2-0.3 1.1-0.5 2.3-0.5 3.5 0 0.6 0.1 1.2 0.3 1.7 0.2 0.6 0.5 1.1 0.9 1.5 0.7 0.7 1.6 1.1 2.6 1.3 0.9 0.2 1.9 0.2 2.9 0.3 4.4 0.7 8.5 2.5 12.1 5.1 3.6 2.5 7 5.4 10.7 7.8 8.4 5 18 7.7 27.8 7.9 9.8 0.2 19.5-0.8 29-2.9 7.6-1.4 15.1-3.5 22.4-6.3 10.9-4.7 21.1-10.8 30.4-18.2 4.3-3.2 8.5-6.6 12.4-10.3 1.3-1.3 2.6-2.6 4-3.8 1.4-1.2 3-2.1 4.7-2.7 2.7-0.7 5.5-0.8 8.3-0.1 2 0.5 4.1 0.7 6.2 0.7 1.1 0 2.1-0.2 3.1-0.5 1-0.4 1.9-1 2.5-1.8 0.9-1.1 1.3-2.4 1.3-3.8s-0.4-2.7-1.1-3.9c-1.5-2.3-3.8-4.1-6.3-5.1-3.5-1.4-7.1-2.5-10.8-3.2-11.3-2.7-22.3-6.7-32.7-11.9-5.2-2.6-10.1-5.4-15.3-8.1-5.2-2.9-10.6-5.4-16.2-7.2-12.9-3.5-26.6-2.9-39.1 1.8-14 4.9-26.5 13.4-36.1 24.7" fill="#F5BD0C"></path><path d="M493.5 272.2c0.7 2.3 4.3 1.9 6.4 2.9 2.1 1 3.3 2.9 5.3 3.1 2.1 0.2 5-0.7 5.3-2.6 0.4-2.6-3.4-4.2-5.8-5.1-3.2-1.5-6.8-1.6-10-0.2-0.7 0.3-1.4 1.2-1.2 1.9z m-34.4-1.2c-2.7-0.9-7.1 3.8-5.8 6.3 0.4 0.7 1.6 1.5 2.4 1.1 0.8-0.4 2.3-3.1 3.6-4 1-0.8 0.8-3.1-0.2-3.4z m0 0" fill="#CD8907"></path><path d="M887.7 829.8c-2 5.2-4.9 10-8.5 14.3-8.4 9-18.6 16.2-29.8 21.2-19 8.8-37.5 18.6-55.5 29.3-11.7 7.8-22.6 16.6-32.7 26.4-8.3 8.7-17.2 16.7-26.6 24.2-9.8 7.2-21.1 12.1-33.1 14-14.7 1.9-29.6-0.4-43.1-6.5-9.7-3.7-18.1-10.2-24-18.8-5-9.2-7.3-19.5-6.8-29.9 0.6-18.3 2.8-36.5 6.6-54.5 2.6-15 5.2-30 6.8-45.1 2.8-27.6 3.1-55.3 1-82.9-0.5-4.6-0.5-9.3 0-13.9 0.6-9.4 8.5-16.6 18-16.5 4.3-0.1 8.6 0.3 12.8 1.1 10 1.2 20 2.9 29.8 5.2 6.1 1.6 12.2 3.8 18.3 5.5 10.2 3 21 3.9 31.6 2.9 11.1-2.6 22.4-4.3 33.8-5.3 4.7 0.2 9.4 1 13.8 2.4 4.6 1.3 8.9 3.6 12.4 6.9 2.5 2.7 4.5 5.8 5.8 9.2 1.9 5.1 3.1 10.4 3.5 15.8 0.2 4.8 0.6 9.6 1.2 14.4 1.7 7.7 5.4 14.9 10.6 20.9 5.3 5.8 11 11.2 17.2 16 5.9 5.2 12.1 10 18.6 14.4 3.1 2.1 6.2 4 9.1 6.3 3 2.2 5.5 5 7.4 8.2 2.4 4.4 3.2 9.5 2 14.4" fill="#F5BD0C"></path><path d="M887.7 829.8c-2 5.2-4.9 10-8.5 14.3-8.4 9-18.6 16.2-29.8 21.2-19 8.8-37.5 18.6-55.5 29.3-11.7 7.8-22.6 16.6-32.7 26.4-8.3 8.7-17.2 16.7-26.6 24.2-9.8 7.2-21.1 12.1-33.1 14-14.7 1.9-29.6-0.4-43.1-6.5-9.7-3.7-18.1-10.2-24-18.8-5-9.2-7.3-19.5-6.8-29.9 0.6-18.3 2.8-36.5 6.6-54.5 2.6-15 5.2-30 6.8-45.1 2.8-27.6 3.1-55.3 1-82.9-0.5-4.6-0.5-9.3 0-13.9 0.6-9.4 8.5-16.6 18-16.5 4.3-0.1 8.6 0.3 12.8 1.1 10 1.2 20 2.9 29.8 5.2 6.1 1.6 12.2 3.8 18.3 5.5 10.2 3 21 3.9 31.6 2.9 11.1-2.6 22.4-4.3 33.8-5.3 4.7 0.2 9.4 1 13.8 2.4 4.6 1.3 8.9 3.6 12.4 6.9 2.5 2.7 4.5 5.8 5.8 9.2 1.9 5.1 3.1 10.4 3.5 15.8 0.2 4.8 0.6 9.6 1.2 14.4 1.7 7.7 5.4 14.9 10.6 20.9 5.3 5.8 11 11.2 17.2 16 5.9 5.2 12.1 10 18.6 14.4 3.1 2.1 6.2 4 9.1 6.3 3 2.2 5.5 5 7.4 8.2 2.4 4.4 3.2 9.5 2 14.4M259.4 676.3c4.9-1.9 10.2-2.4 15.4-1.4 5.2 1 10.1 3.1 14.4 6.1 8.3 6.3 15.5 14.1 21.2 22.8 14.1 19.4 27.6 39.2 39.9 59.8 10 16.7 19.1 33.9 30.6 49.6 7.5 10.2 16 19.7 23.6 29.9 7.9 10 13.9 21.4 17.6 33.5 4.4 16.1 2.6 33.2-4.9 48.1-5.4 10.4-13.5 19.1-23.4 25.1-10 6-21.5 9-33.2 8.7-18.4-2.5-36.2-8.1-52.6-16.6-34.9-13.9-72.8-18.3-108.8-29.1-11.1-3.3-21.9-7.3-33.1-10.3-5-1.2-9.9-2.7-14.7-4.7-4.7-2-8.8-5.4-11.5-9.7-2-3.5-3-7.5-2.9-11.5 0.1-4 0.9-7.9 2.3-11.5 2.7-7.5 7.1-14.2 10-21.6 4.4-12.2 6.1-25.3 5-38.2-0.6-12.9-2.9-25.8-3.6-38.7-0.6-5.8-0.4-11.6 0.6-17.3 1.5-11.4 10.4-20.5 21.9-22.2 5.3-0.9 10.6-1.3 15.9-1 5.3 0.3 10.7 0.3 16 0 5.3-0.3 10.6-1.8 15.3-4.3 4.3-2.6 8.1-6.2 11-10.4 2.9-4.2 5.5-8.5 7.9-13 2.4-4.5 5.1-8.7 8.3-12.7 3-4.1 7.1-7.2 11.8-9.4" fill="#F5BD0C"></path><path d="M259.4 676.4c4.9-1.9 10.2-2.4 15.4-1.4 5.2 1 10.1 3.1 14.4 6.1 8.3 6.3 15.5 14.1 21.2 22.8 14.1 19.4 27.6 39.2 39.9 59.8 10 16.7 19.1 33.9 30.6 49.6 7.5 10.2 16 19.7 23.6 29.9 7.9 10 13.9 21.4 17.6 33.5 4.4 16.1 2.6 33.2-4.9 48.1-5.4 10.4-13.5 19.1-23.4 25.1-10 6-21.5 9-33.2 8.7-18.4-2.5-36.2-8.1-52.6-16.6-34.9-13.9-72.8-18.3-108.8-29.1-11.1-3.3-21.9-7.3-33.1-10.3-5-1.2-9.9-2.7-14.7-4.7-4.7-2-8.8-5.4-11.5-9.7-2-3.5-3-7.5-2.9-11.5 0.1-4 0.9-7.9 2.3-11.5 2.7-7.5 7.1-14.2 10-21.6 4.4-12.2 6.1-25.3 5-38.2-0.6-12.9-2.9-25.7-3.6-38.7-0.6-5.8-0.4-11.6 0.6-17.3 1.5-11.4 10.4-20.5 21.9-22.2 5.3-0.9 10.6-1.3 15.9-1 5.3 0.3 10.7 0.3 16 0 5.3-0.3 10.6-1.8 15.3-4.3 4.3-2.6 8.1-6.2 11-10.4 2.9-4.2 5.5-8.5 7.9-13 2.4-4.5 5.1-8.7 8.3-12.7 3-4.1 7.1-7.3 11.8-9.4" fill="#F5BD0C"></path><path d="M267.1 684.8c4.4-1.7 9.3-2 13.9-0.9s8.9 3.2 12.6 6.2c7.1 6.2 13.1 13.6 17.6 21.9 12 19.4 23.7 39 34.6 59 7.9 15.3 16.8 30.1 26.6 44.2 6.8 9.2 14.6 17.6 21.6 26.6 7.3 8.9 12.8 19 16.2 29.9 4 14.3 2.3 29.6-4.5 42.9-5 9.4-12.5 17.3-21.7 22.6-9.2 5.4-19.8 8-30.4 7.5-16.7-2.6-32.9-7.6-48.2-14.9-30.4-11.1-63.5-12.5-94.7-21.2-11.2-3-22.1-7.1-33.4-9.9-5-1.1-10-2.5-14.8-4.3-4.8-1.8-9-5.2-11.8-9.5-1.8-3.4-2.7-7.2-2.5-11 0.2-3.8 1-7.6 2.4-11.2 2.7-7.1 7-13.6 9.7-20.7 3.8-11 5.1-22.6 3.9-34.2-0.8-11.5-2.9-22.9-3.5-34.5-0.4-5.1-0.2-10.3 0.7-15.4 0.9-5.1 3.3-9.8 6.9-13.6 4.2-3.8 9.4-6.3 15-7 5.6-0.7 11.2-0.7 16.7 0 5.6 0.7 11.2 0.9 16.8 0.8 11 0 21-6.4 25.7-16.4 2.3-4.5 4.3-9.2 5.9-13.9 1.7-4.8 4-9.3 6.7-13.6 2.8-4.3 6.8-7.7 11.5-9.7" fill="#F5BD0C"></path></svg>`,
  router: `<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M423.36 615.36v-403.733333a5.333333 5.333333 0 0 0-5.333333-5.333334h-64a5.333333 5.333333 0 0 0-5.333334 5.333334v403.733333a5.333333 5.333333 0 0 1-5.333333 5.333333h-53.013333a5.333333 5.333333 0 0 1-5.333334-5.333333v-403.733333a5.333333 5.333333 0 0 0-5.333333-5.333334h-64a5.333333 5.333333 0 0 0-5.333333 5.333334v403.733333a5.333333 5.333333 0 0 1-5.333334 5.333333H112a5.333333 5.333333 0 0 0-5.333333 5.333334V858.666667a5.333333 5.333333 0 0 0 5.333333 5.333333h64a5.333333 5.333333 0 0 1 5.333333 5.333333v42.666667a5.333333 5.333333 0 0 0 5.333334 5.333333h64a5.333333 5.333333 0 0 0 5.333333-5.333333v-42.666667a5.333333 5.333333 0 0 1 5.333333-5.333333h501.333334a5.333333 5.333333 0 0 1 5.333333 5.333333v42.666667a5.333333 5.333333 0 0 0 5.333333 5.333333h64a5.333333 5.333333 0 0 0 5.333334-5.333333v-42.666667a5.333333 5.333333 0 0 1 5.333333-5.333333h64a5.333333 5.333333 0 0 0 5.333333-5.333333v-232.64a5.333333 5.333333 0 0 0-5.333333-5.333334H428.693333a5.333333 5.333333 0 0 1-5.333333-5.333333zM181.333333 784v-83.306667a5.333333 5.333333 0 0 1 5.333334-5.333333h650.666666a5.333333 5.333333 0 0 1 5.333334 5.333333V784a5.333333 5.333333 0 0 1-5.333334 5.333333H186.666667a5.333333 5.333333 0 0 1-5.333334-5.333333zM285.013333 144a37.333333 37.333333 0 0 0-38.506666-37.333333 38.4 38.4 0 0 0-36.16 38.88V176a5.333333 5.333333 0 0 0 5.333333 5.333333h64a5.333333 5.333333 0 0 0 5.333333-5.333333zM423.36 144a37.333333 37.333333 0 0 0-38.506667-37.333333 38.4 38.4 0 0 0-36.16 38.88V176a5.333333 5.333333 0 0 0 5.333334 5.333333h64a5.333333 5.333333 0 0 0 5.333333-5.333333z"></path><path d="M537.706667 352l46.026666 44.906667a5.333333 5.333333 0 0 0 7.893334-0.426667 96 96 0 0 0 0-125.493333 5.333333 5.333333 0 0 0-7.893334-0.373334l-46.026666 44.853334a5.333333 5.333333 0 0 0-0.64 6.933333 21.333333 21.333333 0 0 1 3.306666 11.413333 21.333333 21.333333 0 0 1-3.253333 11.306667 5.333333 5.333333 0 0 0 0.586667 6.88z"></path><path d="M620.053333 432.32l45.866667 44.693333a5.333333 5.333333 0 0 0 7.68 0 210.613333 210.613333 0 0 0 0-286.186666 5.333333 5.333333 0 0 0-7.68 0l-45.866667 44.693333a5.333333 5.333333 0 0 0 0 7.466667 135.68 135.68 0 0 1 0 182.186666 5.333333 5.333333 0 0 0 0 7.146667z"></path><path d="M702.133333 512.32a5.333333 5.333333 0 0 1 0-7.466667 250.08 250.08 0 0 0 0-342.133333 5.333333 5.333333 0 0 1 0-7.52l45.92-44.693333a5.333333 5.333333 0 0 1 7.626667 0 325.333333 325.333333 0 0 1 0 446.293333 5.333333 5.333333 0 0 1-7.68 0z"></path><path d="M266.346667 742.346667m-24 0a24 24 0 1 0 48 0 24 24 0 1 0-48 0Z"></path><path d="M363.626667 742.346667m-24 0a24 24 0 1 0 48 0 24 24 0 1 0-48 0Z"></path><path d="M460.906667 742.346667m-24 0a24 24 0 1 0 48 0 24 24 0 1 0-48 0Z"></path><path d="M558.186667 742.346667m-24 0a24 24 0 1 0 48 0 24 24 0 1 0-48 0Z"></path></svg>`,
  nas: `<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M888 128H170.4c-39.6 0-71.9 32.2-72 71.7-0.3 2.7-0.4 5.5-0.4 8.2v607.6c0 2.8 0.1 5.5 0.4 8.3 0.2 39.5 32.4 71.7 72 71.7h4.6c1 0 2 0.1 3 0.1h29c1 0 2 0 3-0.1h678c39.7 0 72-32.3 72-72V200c0-39.7-32.3-72-72-72z m-220 72v623.6H515.5V200H668zM192.5 447.1c-19.9 0-36-16.1-36-36s16.1-36 36-36 36 16.1 36 36-16.1 36-36 36z m0-118.3c-19.9 0-36-16.1-36-36s16.1-36 36-36 36 16.1 36 36-16.1 36-36 36zM286.6 200h157v623.6h-157c0.3-2.6 0.4-5.3 0.4-7.9V208c0-2.7-0.2-5.4-0.4-8zM888 823.6H740V200h148v623.6z"></path><path d="M329.8 256.3h72v120h-72zM555.8 256.3h72v120h-72zM777.2 256.3h72v120h-72z"></path></svg>`,
  firewall: `<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M959.146667 129.706667L515.413333 0h-6.826666l-443.733334 129.706667c-10.24 3.413333-13.653333 10.24-13.653333 17.066666v474.453334c0 187.733333 296.96 354.986667 457.386667 402.773333h6.826666c160.426667-47.786667 457.386667-215.04 457.386667-402.773333V146.773333c0-6.826667-3.413333-13.653333-13.653333-17.066666z m-88.746667 501.76c0 109.226667-177.493333 228.693333-351.573333 290.133333H512c-3.413333 0-6.826667 0-10.24-3.413333-3.413333-3.413333-6.826667-6.826667-6.826667-13.653334V512H170.666667c-10.24 0-17.066667-6.826667-17.066667-17.066667v-273.066666c0-6.826667 3.413333-13.653333 13.653333-17.066667l341.333334-102.4c3.413333 0 10.24 0 13.653333 3.413333s6.826667 6.826667 6.826667 13.653334V477.866667H853.333333c10.24 0 17.066667 6.826667 17.066667 17.066666v136.533334z"></path></svg>`,
};

/** Payload type a dragged tab carries: 栏内重排与独立窗口拖回共用它，落点按它识别本页签拖放。 */
export const TAB_DRAG_TYPE = 'application/x-novoterminal-tab';

/** 最近连接保存数量，与 electron/store/assetStore.js 的 RECENT_LIMIT 保持一致 */
export const RECENT_LIMIT = 50;

/** 日志总量（MB）范围，与 electron/store/settings.js 的 LOG_TOTAL_* 保持一致 */
export const LOG_TOTAL_DEFAULT_MB = 20;
export const LOG_TOTAL_MIN_MB = 10;
export const LOG_TOTAL_MAX_MB = 200;

/** UI font choices for the settings dialog; 'default' keeps the built-in stack */
export const UI_FONTS = [
  { id: 'default', family: '' },
  { id: 'yahei', family: "'Microsoft YaHei', 'PingFang SC', sans-serif" },
  { id: 'pingfang', family: "'PingFang SC', -apple-system, sans-serif" },
  { id: 'simsun', family: "'SimSun', 'Songti SC', serif" },
  { id: 'mono', family: "Consolas, 'Courier New', monospace" },
];

/** 注册表查询只认自有属性：导入或手改的数据可能带 'constructor' 这类原型链键。 */
function own(map, key) {
  return key && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
}

/**
 * 资产类型目录：仅作识别用途，不再决定可用的访问方式（原 win/mac/linux 方式目录与推荐位随之取消）。
 * generic 走 Element 内置字形，所以不带 SVG。
 */
export const ASSET_ICONS = [
  { id: 'linux', nameKey: 'os.linux' },
  { id: 'win', nameKey: 'os.win' },
  { id: 'mac', nameKey: 'os.mac' },
  { id: 'router', nameKey: 'asset.iconRouter' },
  { id: 'nas', nameKey: 'asset.iconNas' },
  { id: 'firewall', nameKey: 'asset.iconFirewall' },
  { id: 'generic', nameKey: 'asset.iconGeneric', glyph: 'Platform' },
];

export function assetIcon(id) {
  return own(ASSET_SVG, id) || '';
}

export function assetIconGlyph(id) {
  return id === 'generic' ? 'Platform' : '';
}

/**
 * 方式行的凭证来源，界面上就是那颗胶囊：方式自定义优先，否则跟随主凭证；
 * 两边都没配就是 none，连接时由主进程当场要一次口令。
 */
export function authSourceOf(mainMode, methodAuth) {
  if (methodAuth && methodAuth.use === 'custom') return 'custom';
  return mainMode && mainMode !== 'none' ? 'main' : 'none';
}

export function methodPillClass(id) {
  const protocol = getProtocol(id);
  return protocol ? protocol.pillClass : '';
}

/**
 * RDP 外部客户端程序目录：按客户机系统区分可选程序。
 * Windows：系统自带 mstsc；如装了 FreeRDP MSI，可选 wfreerdp（原生 Win32 客户端）。
 * macOS/Linux：FreeRDP 的 xfreerdp（mac 需 XQuartz）。
 * key 与 OS_KEY 一致（win/mac/linux）。
 */
export const RDP_CLIENT_CATALOG = {
  win: [
    { value: 'mstsc', labelKey: 'adv.rdp.client.mstsc' },
    { value: 'wfreerdp', labelKey: 'adv.rdp.client.wfreerdp' },
  ],
  mac: [{ value: 'xfreerdp', labelKey: 'adv.rdp.client.xfreerdp' }],
  linux: [{ value: 'xfreerdp', labelKey: 'adv.rdp.client.xfreerdp' }],
};

/** 将 process.platform / api.platform 归一化为 OS_KEY（win/mac/linux） */
export function osKeyFromPlatform(platform) {
  const p = String(platform || '').toLowerCase();
  if (p === 'win32' || p === 'win' || p === 'windows') return 'win';
  if (p === 'darwin' || p === 'mac' || p === 'macos') return 'mac';
  if (p === 'linux') return 'linux';
  // 浏览器预览（无 Electron 桥）场景：按 UA 推断客户机系统，避免误报"无可选客户端"
  if (!platform) {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    const ua = nav && navigator.userAgent ? navigator.userAgent : '';
    if (nav && (nav.platform === 'Win32' || /windows|win32/i.test(ua))) return 'win';
    if (nav && (nav.platform === 'MacIntel' || /macintosh|mac os|mac os x/i.test(ua))) return 'mac';
    if (nav && /linux/i.test(ua)) return 'linux';
  }
  return '';
}

/** Advanced settings defaults — used when user leaves fields empty / never opens the dialog */
export const ADVANCED_DEFAULTS = {
  rdp: {
    // engine: 'ironrdp' 走内置 IronRDP-WASM（默认）；'external' 走外部客户端程序（如 mstsc）
    engine: 'ironrdp',
    client: '', // 外部客户端 id，按客户机系统选择，见 RDP_CLIENT_CATALOG
    clientPath: '', // 外部客户端可执行文件绝对路径，留空时按默认安装位置/PATH 探测
    resolution: 'auto',
    screenMode: 'fullscreen',
    monitors: 'single',
    promptCredentials: false,
    adminSession: false,
    // IronRDP-WASM 引擎专属
    clipboard: true,
    nla: true,
  },
  ssh: {
    charset: 'UTF-8',
    term: 'xterm-256color',
    scrollback: 2000,
    keepAlive: 30,
    compression: false,
    proxyJump: '',
    x11Forward: false,
    x11Display: '',
    hostKeyPolicy: 'ask',
  },
  telnet: {
    charset: 'UTF-8',
    term: 'xterm',
    scrollback: 2000,
    connectTimeout: 20,
  },
  vnc: {
    compressLevel: 6,
    jpegQuality: 6,
    shared: true,
    viewOnly: false,
    scale: 'fit',
    clipboard: true,
  },
  // SFTP 的认证来自自己那一行的凭证配置，跳板机与主机密钥策略仍复用同资产 SSH 行；此处只放传输专属参数
  sftp: {
    concurrentTransfers: 16,
    chunkSize: 64,
    compression: false,
    connectTimeout: 20,
    overwrite: 'ask',
  },
};

/** Form schema for MethodAdvancedDialog — type: select | switch | number | text */
export const ADVANCED_FIELDS = {
  rdp: [
    {
      key: 'engine',
      type: 'engineRadio',
      labelKey: 'adv.rdp.engine',
      options: [
        { value: 'ironrdp', labelKey: 'adv.rdp.engine.ironrdp' },
        { value: 'external', labelKey: 'adv.rdp.engine.external' },
      ],
    },
    {
      key: 'client',
      type: 'clientSelect',
      labelKey: 'adv.rdp.client',
      engines: ['external'],
    },
    {
      key: 'clientPath',
      type: 'clientPathInput',
      labelKey: 'adv.rdp.clientPath',
      placeholderKey: 'adv.rdp.clientPath.ph',
      engines: ['external'],
      clients: ['mstsc', 'xfreerdp', 'wfreerdp'],
    },
    {
      key: 'resolution',
      type: 'select',
      labelKey: 'adv.rdp.resolution',
      engines: ['external', 'ironrdp'],
      clients: ['mstsc', 'xfreerdp', 'wfreerdp'],
      options: [
        { value: 'auto', labelKey: 'adv.rdp.resolution.auto' },
        { value: '1024x768', label: '1024 × 768' },
        { value: '1280x800', label: '1280 × 800' },
        { value: '1366x768', label: '1366 × 768' },
        { value: '1600x900', label: '1600 × 900' },
        { value: '1920x1080', label: '1920 × 1080' },
        { value: '2560x1440', label: '2560 × 1440' },
        { value: '3840x2160', label: '3840 × 2160' },
      ],
    },
    {
      key: 'screenMode',
      type: 'select',
      labelKey: 'adv.rdp.screenMode',
      engines: ['external'],
      clients: ['mstsc', 'xfreerdp', 'wfreerdp'],
      options: [
        { value: 'window', labelKey: 'adv.rdp.screenMode.window' },
        { value: 'fullscreen', labelKey: 'adv.rdp.screenMode.fullscreen' },
      ],
    },
    {
      key: 'monitors',
      type: 'select',
      labelKey: 'adv.rdp.monitors',
      engines: ['external'],
      clients: ['mstsc', 'xfreerdp', 'wfreerdp'],
      options: [
        { value: 'single', labelKey: 'adv.rdp.monitors.single' },
        { value: 'multi', labelKey: 'adv.rdp.monitors.multi' },
      ],
    },
    {
      key: 'clipboard',
      type: 'switch',
      labelKey: 'adv.rdp.clipboard',
      engines: ['ironrdp', 'external'],
      clients: ['xfreerdp', 'wfreerdp'],
    },
    {
      key: 'promptCredentials',
      type: 'switch',
      labelKey: 'adv.rdp.promptCredentials',
      engines: ['external'],
      clients: ['mstsc'],
    },
    { key: 'adminSession', type: 'switch', labelKey: 'adv.rdp.adminSession', engines: ['external'], clients: ['mstsc', 'xfreerdp', 'wfreerdp'] },
    // IronRDP-WASM 引擎专属能力；xfreerdp/wfreerdp 通过 /sec:nla:off 单独关掉 NLA
    { key: 'nla', type: 'switch', labelKey: 'adv.rdp.nla', engines: ['ironrdp', 'external'], clients: ['xfreerdp', 'wfreerdp'] },
  ],
  ssh: [
    {
      key: 'charset',
      type: 'select',
      labelKey: 'adv.ssh.charset',
      hintKey: 'adv.ssh.charsetHint',
      options: [
        { value: 'UTF-8', label: 'UTF-8' },
        { value: 'GBK', label: 'GBK' },
        { value: 'GB2312', label: 'GB2312' },
        { value: 'Big5', label: 'Big5' },
        { value: 'ISO-8859-1', label: 'ISO-8859-1' },
        { value: 'ASCII', label: 'ASCII' },
      ],
    },
    {
      key: 'term',
      type: 'select',
      labelKey: 'adv.ssh.term',
      options: [
        { value: 'xterm-256color', label: 'xterm-256color' },
        { value: 'xterm', label: 'xterm' },
        { value: 'vt100', label: 'vt100' },
        { value: 'linux', label: 'linux' },
        { value: 'ansi', label: 'ansi' },
      ],
    },
    {
      key: 'scrollback',
      type: 'number',
      labelKey: 'adv.ssh.scrollback',
      hintKey: 'adv.ssh.scrollbackHint',
      min: 100,
      max: 20000,
      integer: true,
      placeholderKey: 'adv.ssh.scrollbackPh',
    },
    { key: 'keepAlive', type: 'number', labelKey: 'adv.ssh.keepAlive', min: 0, max: 3600, integer: true, placeholderKey: 'adv.ssh.keepAlivePh' },
    { key: 'compression', type: 'switch', labelKey: 'adv.ssh.compression' },
    { key: 'proxyJump', type: 'text', labelKey: 'adv.ssh.proxyJump', placeholderKey: 'adv.ssh.proxyJumpPh', hintKey: 'adv.ssh.proxyJumpHint' },
    { key: 'x11Forward', type: 'switch', labelKey: 'adv.ssh.x11Forward', hintKey: 'adv.ssh.x11Hint' },
    { key: 'x11Display', type: 'text', labelKey: 'adv.ssh.x11Display', placeholderKey: 'adv.ssh.x11DisplayPh', showWhen: { x11Forward: true } },
    {
      key: 'hostKeyPolicy',
      type: 'select',
      labelKey: 'adv.ssh.hostKeyPolicy',
      options: [
        { value: 'ask', labelKey: 'adv.ssh.hostKey.ask' },
        { value: 'accept-new', labelKey: 'adv.ssh.hostKey.acceptNew' },
        { value: 'strict', labelKey: 'adv.ssh.hostKey.strict' },
      ],
    },
  ],
  telnet: [
    {
      key: 'charset',
      type: 'select',
      labelKey: 'adv.telnet.charset',
      hintKey: 'adv.telnet.charsetHint',
      options: [
        { value: 'UTF-8', label: 'UTF-8' },
        { value: 'GBK', label: 'GBK' },
        { value: 'GB2312', label: 'GB2312' },
        { value: 'Big5', label: 'Big5' },
        { value: 'ISO-8859-1', label: 'ISO-8859-1' },
        { value: 'ASCII', label: 'ASCII' },
      ],
    },
    {
      key: 'term',
      type: 'select',
      labelKey: 'adv.telnet.term',
      options: [
        { value: 'xterm', label: 'xterm' },
        { value: 'xterm-256color', label: 'xterm-256color' },
        { value: 'vt100', label: 'vt100' },
        { value: 'linux', label: 'linux' },
        { value: 'ansi', label: 'ansi' },
      ],
    },
    {
      key: 'scrollback',
      type: 'number',
      labelKey: 'adv.telnet.scrollback',
      hintKey: 'adv.telnet.scrollbackHint',
      min: 100,
      max: 20000,
      integer: true,
      placeholderKey: 'adv.telnet.scrollbackPh',
    },
    {
      key: 'connectTimeout',
      type: 'number',
      labelKey: 'adv.telnet.connectTimeout',
      min: 5,
      max: 300,
      integer: true,
      placeholderKey: 'adv.telnet.connectTimeoutPh',
    },
  ],
  vnc: [
    { key: 'compressLevel', type: 'number', labelKey: 'adv.vnc.compressLevel', min: 0, max: 9, integer: true, placeholderKey: 'adv.vnc.levelPh' },
    { key: 'jpegQuality', type: 'number', labelKey: 'adv.vnc.jpegQuality', min: 0, max: 9, integer: true, placeholderKey: 'adv.vnc.levelPh' },
    {
      key: 'scale',
      type: 'select',
      labelKey: 'adv.vnc.scale',
      options: [
        { value: 'fit', labelKey: 'adv.vnc.scale.fit' },
        { value: '100', label: '100%' },
        { value: '75', label: '75%' },
        { value: '50', label: '50%' },
        { value: '150', label: '150%' },
        { value: '200', label: '200%' },
      ],
    },
    { key: 'shared', type: 'switch', labelKey: 'adv.vnc.shared' },
    { key: 'viewOnly', type: 'switch', labelKey: 'adv.vnc.viewOnly' },
    { key: 'clipboard', type: 'switch', labelKey: 'adv.vnc.clipboard' },
  ],
  sftp: [
    {
      key: 'concurrentTransfers',
      type: 'number',
      labelKey: 'adv.sftp.concurrent',
      min: 1,
      max: 16,
      integer: true,
      placeholderKey: 'adv.sftp.concurrentPh',
      hintKey: 'adv.sftp.concurrentHint',
    },
    {
      key: 'chunkSize',
      type: 'select',
      labelKey: 'adv.sftp.chunk',
      hintKey: 'adv.sftp.chunkHint',
      options: [
        { value: 32, label: '32 KB' },
        { value: 64, label: '64 KB' },
        { value: 256, label: '256 KB' },
        { value: 1024, label: '1 MB' },
      ],
    },
    { key: 'compression', type: 'switch', labelKey: 'adv.sftp.compression', hintKey: 'adv.sftp.compressionHint' },
    {
      key: 'connectTimeout',
      type: 'number',
      labelKey: 'adv.sftp.timeout',
      min: 5,
      max: 300,
      integer: true,
      placeholderKey: 'adv.sftp.timeoutPh',
      hintKey: 'adv.sftp.timeoutHint',
    },
    {
      key: 'overwrite',
      type: 'select',
      labelKey: 'adv.sftp.overwrite',
      options: [
        { value: 'ask', labelKey: 'adv.sftp.overwrite.ask' },
        { value: 'replace', labelKey: 'adv.sftp.overwrite.replace' },
        { value: 'skip', labelKey: 'adv.sftp.overwrite.skip' },
      ],
    },
  ],
};

export function advancedKey(methodId) {
  const id = String(methodId || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(ADVANCED_DEFAULTS, id) ? id : '';
}

/**
 * 渲染端的宽松版本：只用来渲染高级参数表单与预览，空白/非法值静默回落默认值。
 * 建连时主进程会用 electron/ssh|telnet/connection.js 的严格版本再校验一次，那里类型不符会
 * 直接抛 SSH_CONFIG / TELNET_CONFIG——两边宽严不同是故意的，别为了「一致」把这里改成抛错。
 */
export function resolveAdvanced(methodId, saved) {
  const key = advancedKey(methodId);
  const base = { ...(ADVANCED_DEFAULTS[key] || {}) };
  if (!saved || typeof saved !== 'object') return base;
  const fields = ADVANCED_FIELDS[key] || [];
  fields.forEach((f) => {
    const v = saved[f.key];
    if (v === undefined || v === null) return;
    if (f.type === 'text' && String(v).trim() === '') return;
    if (f.type === 'number') {
      const n = Number(v);
      if (Number.isNaN(n) || String(v).trim() === '') return;
      base[f.key] = n;
      return;
    }
    if (f.type === 'switch') {
      base[f.key] = !!v;
      return;
    }
    if (v !== '') base[f.key] = v;
  });
  return base;
}

/** xterm.js default ANSI palette (16 colors) — Xshell classic black fallback */
const XTERM_ANSI_DEFAULT = [
  '#000000', '#cd0000', '#00cd00', '#cdcd00', '#0000ee', '#cd00cd', '#00cdcd', '#e5e5e5',
  '#7f7f7f', '#ff0000', '#00ff00', '#ffff00', '#5c5cff', '#ff00ff', '#00ffff', '#ffffff',
];

/** Default SSH terminal color scheme — Xshell classic black window */
export const SSH_THEME_DEFAULT = {
  background: '#000000',
  foreground: '#c0c0c0',
  cursor: '#ffffff',
  ansi: XTERM_ANSI_DEFAULT.slice(),
};

/** Merge a saved color scheme over defaults; missing keys fall back to default */
export function resolveSshTheme(saved) {
  const base = {
    background: SSH_THEME_DEFAULT.background,
    foreground: SSH_THEME_DEFAULT.foreground,
    cursor: SSH_THEME_DEFAULT.cursor,
    ansi: SSH_THEME_DEFAULT.ansi.slice(),
  };
  if (!saved || typeof saved !== 'object') return base;
  if (typeof saved.background === 'string' && saved.background) base.background = saved.background;
  if (typeof saved.foreground === 'string' && saved.foreground) base.foreground = saved.foreground;
  if (typeof saved.cursor === 'string' && saved.cursor) base.cursor = saved.cursor;
  if (Array.isArray(saved.ansi) && saved.ansi.length === 16) {
    base.ansi = saved.ansi.map((c) => (typeof c === 'string' && c ? c : XTERM_ANSI_DEFAULT[0]));
  }
  return base;
}

/**
 * 自定义配色初值：用户没编辑过时「自定义」这一项也该是一套完整配色，
 * 不能在列表里占一个空壳（点击选中后终端就没颜色可用了）。
 */
export const CUSTOM_THEME_DEFAULT = {
  background: '#1e1e1e',
  foreground: '#d4d4d4',
  cursor: '#ffffff',
  ansi: ['#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
    '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#e5e5e5'],
};

/** Map a color scheme into xterm.js theme options */
export function sshThemeToXterm(colors) {
  const t = resolveSshTheme(colors);
  const a = t.ansi;
  return {
    background: t.background,
    foreground: t.foreground,
    cursor: t.cursor,
    cursorAccent: t.background,
    selectionBackground: 'rgba(64,158,255,0.35)',
    black: a[0], red: a[1], green: a[2], yellow: a[3],
    blue: a[4], magenta: a[5], cyan: a[6], white: a[7],
    brightBlack: a[8], brightRed: a[9], brightGreen: a[10], brightYellow: a[11],
    brightBlue: a[12], brightMagenta: a[13], brightCyan: a[14], brightWhite: a[15],
  };
}

/**
 * 内置终端配色。id 持久化在设置里，custom 项由用户自定义覆盖。
 * 每套结构都兼容 resolveSshTheme（background / foreground / cursor / ansi[16]）。
 */
export const TERMINAL_THEMES = [
  { id: 'xshell', zh: 'Xshell 经典', en: 'Xshell Classic', ...SSH_THEME_DEFAULT, ansi: SSH_THEME_DEFAULT.ansi.slice() },
  {
    id: 'night3024', zh: 'Night 3024 夜晚', en: 'Night 3024',
    background: '#090300', foreground: '#a5a2a2', cursor: '#a5a2a2',
    ansi: ['#090300', '#db2d20', '#01a252', '#fded02', '#01a0e4', '#a16a94', '#b5e4f4', '#a5a2a2',
      '#5c5855', '#e8bbd0', '#3a3432', '#4a4543', '#807d7c', '#d6d5d4', '#cdab53', '#f7f7f7'],
  },
  {
    id: 'dracula', zh: 'Dracula 德古拉', en: 'Dracula',
    background: '#282a36', foreground: '#f8f8f2', cursor: '#f8f8f2',
    ansi: ['#21222c', '#ff5555', '#50fa7b', '#f1fa8c', '#bd93f9', '#ff79c6', '#8be9fd', '#f8f8f2',
      '#6272a4', '#ff6e6e', '#69ff94', '#ffffa5', '#d6acff', '#ff92df', '#a4ffff', '#ffffff'],
  },
  {
    id: 'solarized-dark', zh: 'Solarized 深色', en: 'Solarized Dark',
    background: '#002b36', foreground: '#839496', cursor: '#839496',
    ansi: ['#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5',
      '#002b36', '#cb4b16', '#586e75', '#657b83', '#839496', '#6c71c4', '#93a1a1', '#fdf6e3'],
  },
  {
    id: 'solarized-light', zh: 'Solarized 浅色', en: 'Solarized Light',
    background: '#fdf6e3', foreground: '#657b83', cursor: '#657b83',
    ansi: ['#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5',
      '#002b36', '#cb4b16', '#586e75', '#657b83', '#839496', '#6c71c4', '#93a1a1', '#fdf6e3'],
  },
  {
    id: 'one-dark', zh: 'One Dark', en: 'One Dark',
    background: '#282c34', foreground: '#abb2bf', cursor: '#528bff',
    ansi: ['#282c34', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#abb2bf',
      '#5c6370', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#ffffff'],
  },
  {
    id: 'nord', zh: 'Nord 北境', en: 'Nord',
    background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9',
    ansi: ['#3b4252', '#bf616a', '#a3be8c', '#ebcb8b', '#81a1c1', '#b48ead', '#88c0d0', '#e5e9f0',
      '#4c566a', '#bf616a', '#a3be8c', '#ebcb8b', '#81a1c1', '#b48ead', '#8fbcbb', '#eceff4'],
  },
  {
    id: 'gruvbox-dark', zh: 'Gruvbox 复古', en: 'Gruvbox Dark',
    background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2',
    ansi: ['#282828', '#cc241d', '#98971a', '#d79921', '#458588', '#b16286', '#689d6a', '#a89984',
      '#928374', '#fb4934', '#b8bb26', '#fabd2f', '#83a598', '#d3869b', '#8ec07c', '#ebdbb2'],
  },
  {
    id: 'monokai', zh: 'Monokai 莫诺凯', en: 'Monokai',
    background: '#272822', foreground: '#f8f8f2', cursor: '#f8f8f0',
    ansi: ['#272822', '#f92672', '#a6e22e', '#f4bf75', '#66d9ef', '#ae81ff', '#a1efe4', '#f8f8f2',
      '#75715e', '#f92672', '#a6e22e', '#f4bf75', '#66d9ef', '#ae81ff', '#a1efe4', '#f9f8f5'],
  },
  {
    id: 'afterglow', zh: 'Afterglow 余晖', en: 'Afterglow',
    background: '#222222', foreground: '#d0d0d0', cursor: '#d0d0d0',
    ansi: ['#151515', '#ac4142', '#7e8e50', '#e5b567', '#6c99bb', '#9f4e85', '#7dd6cf', '#d0d0d0',
      '#505050', '#ac4142', '#7e8e50', '#e5b567', '#6c99bb', '#9f4e85', '#7dd6cf', '#f5f5f5'],
  },
  {
    id: 'atom', zh: 'Atom 原子', en: 'Atom',
    background: '#161719', foreground: '#c5c8c6', cursor: '#c5c8c6',
    ansi: ['#000000', '#fd5ff1', '#87c38a', '#ffd7b1', '#85befd', '#b9b6fc', '#85befd', '#e0e0e0',
      '#000000', '#fd5ff1', '#94fa36', '#f5ffa8', '#96cbfe', '#b9b6fc', '#85befd', '#e0e0e0'],
  },
];

export function findTerminalTheme(id) {
  return TERMINAL_THEMES.find((t) => t.id === id) || null;
}

/** 设置里的终端配色：{ id: '内置 id' | 'custom', custom }，custom 缺失时按内置方案解析 */
export function resolveTerminalTheme(saved) {
  const s = saved && typeof saved === 'object' ? saved : {};
  if (s.id === 'custom' && s.custom) return resolveSshTheme(s.custom);
  const hit = findTerminalTheme(s.id);
  return resolveSshTheme(hit || null);
}

/**
 * AI 助手目录：权限三档的 id 必须与 electron/ai/aiSettings.js 的 PERMISSIONS 一致，
 * 文案由 i18n 的 ai.perm.<id> / ai.permDesc.<id> 承载。
 */
export const AI_PERMISSIONS = [
  { id: 'ask', icon: 'QuestionFilled' },
  { id: 'auto', icon: 'Check' },
  { id: 'full', icon: 'Warning' },
];

export const AI_THINKING_LEVELS = ['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export const AI_DEFAULTS = {
  enabled: true,
  permission: 'auto',
  // 用户级审批规则：由「始终允许」沉淀，判定时叠加在内置默认规则与三档级别之上
  permissionRules: [],
  readScreen: true,
  commandTimeoutSec: 300,
  maxTurns: 80,
  temperature: 0.2,
  compaction: { enabled: true, reservePercent: 15, recentPercent: 35 },
  services: [],
  defaultRef: null,
  // 联网搜索：baseUrl 留空表示跟随服务商默认地址，切换服务商时由界面清空；
  // freshness 是跨服务商的通用过滤参数，不支持的服务商由适配层忽略
  search: { enabled: false, provider: 'tavily', baseUrl: '', apiKey: '', maxResults: 5, freshness: 'any' },
};

export const AI_LIMITS = {
  commandTimeoutSec: [10, 1800],
  maxTurns: [3, 300],
  temperature: [0, 0.5],
  // 上下文窗口按 k token 输入（1k = 1000 token），与 electron/ai/aiSettings.js 的收敛范围一致
  contextK: [64, 1024],
};

export const AI_CONTEXT_DEFAULT_K = 256;

/**
 * 主流模型的窗口初值（k token），只用于新增、拉取和旧记录缺字段时的预填：
 * 一旦保存就写成明确数字，界面显示的量即生效的量。
 * 这份表必须与 `electron/ai/aiSettings.js` 的 `CONTEXT_PRESETS` 一致——那边用它补旧记录缺的
 * contextTokens，改一处必须改两处。
 */
export const AI_CONTEXT_PRESETS = [
  ['gpt-4.1', 1000],
  ['gpt-4.5', 400],
  ['gpt-5', 400],
  ['gpt-4o', 128],
  ['gpt-4-turbo', 128],
  ['chatgpt-4o', 128],
  ['o1', 200],
  ['o3', 200],
  ['o4', 200],
  ['claude', 200],
  ['gemini', 1000],
  ['deepseek', 128],
  ['qwen', 128],
  ['kimi', 128],
  ['moonshot', 128],
  ['glm', 128],
  ['llama', 128],
  ['mistral', 128],
  ['gemma', 128],
  ['command', 128],
];

/** 编辑模型弹框的上下文快捷项（k token）：输入档与输出档各一条。 */
export const AI_CTX_IN_PRESETS = [128, 256, 512, 1024];
export const AI_CTX_OUT_PRESETS = [4, 16, 32, 128];

/**
 * 联网搜索的服务商下拉项，必须与 electron/ai/tools/webSearch.js 的 PROVIDERS 一致：
 * 那边承载真实请求与响应解析，这边只给设置页下拉与默认地址占位。改一处必须改两处。
 */
export const AI_SEARCH_PROVIDERS = [
  { id: 'tavily', label: 'Tavily', baseUrl: 'https://api.tavily.com' },
  { id: 'brave', label: 'Brave Search', baseUrl: 'https://api.search.brave.com' },
  { id: 'bocha', label: '博查 Bocha', baseUrl: 'https://api.bochaai.com' },
  { id: 'exa', label: 'Exa', baseUrl: 'https://api.exa.ai' },
  { id: 'bailian', label: '百炼 Web Search', baseUrl: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch' },
];

export const AI_SEARCH_LIMITS = {
  maxResults: [1, 10],
};

/** 联网搜索的时效范围选项，必须与 electron/ai/aiSettings.js 的 SEARCH_FRESHNESS 一致。 */
export const AI_SEARCH_FRESHNESS = [
  { id: 'any' },
  { id: 'day' },
  { id: 'week' },
  { id: 'month' },
  { id: 'year' },
];

/**
 * 审批规则的可编辑口径：action、effect 与条数上限必须与 electron/ai/tools/aiPermission.js 的
 * 判定动作、EFFECTS、MAX_RULES 一致；改一处必须改两处。
 */
export const AI_RULE_ACTIONS = ['shell', 'read', 'edit', 'transfer', 'websearch', 'webfetch', '*'];
export const AI_RULE_EFFECTS = ['allow', 'ask', 'deny'];
export const AI_RULE_MAX = 300;

/**
 * 内置默认规则只读展示用，必须与 electron/ai/tools/aiPermission.js 的 DEFAULT_RULES 保持一致，
 * 顺序与内容都不能只改一边。
 */
export const AI_DEFAULT_PERMISSION_RULES = [
  { action: 'read', resource: '*.env', effect: 'ask' },
  { action: 'read', resource: '*.env.*', effect: 'ask' },
  { action: 'read', resource: '*.env.example', effect: 'allow' },
  { action: 'read', resource: '*id_rsa*', effect: 'ask' },
  { action: 'read', resource: '*id_ed25519*', effect: 'ask' },
  { action: 'read', resource: '*.pem', effect: 'ask' },
  { action: 'read', resource: '*.key', effect: 'ask' },
  { action: 'read', resource: '*credentials*', effect: 'ask' },
];

/** Element async-validator: required with i18n at validate time */
export function requiredRule(t, key, trigger = 'blur') {
  return {
    validator(rule, value, cb) {
      const empty =
        value == null ||
        (typeof value === 'string' && !value.trim()) ||
        (Array.isArray(value) && !value.length);
      if (empty) cb(new Error(t(key)));
      else cb();
    },
    trigger,
  };
}

export function patternRule(t, key, re, trigger = 'blur') {
  return {
    validator(rule, value, cb) {
      const v = String(value == null ? '' : value).trim();
      if (!v) cb(); // required handled separately
      else if (!re.test(v)) cb(new Error(t(key)));
      else cb();
    },
    trigger,
  };
}
