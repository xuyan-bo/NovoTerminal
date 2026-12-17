<template>
  <svg class="icon-defs" aria-hidden="true">
    <defs>
      <linearGradient id="i-logo-panel" x1="19" y1="7" x2="87" y2="122" gradientUnits="userSpaceOnUse">
        <stop stop-color="#6CC5FF"/>
        <stop offset=".52" stop-color="#409EFF"/>
        <stop offset="1" stop-color="#3988EC"/>
      </linearGradient>
      <linearGradient id="i-logo-spark" x1="84" y1="12" x2="107" y2="56" gradientUnits="userSpaceOnUse">
        <stop stop-color="#73D6FF"/>
        <stop offset=".55" stop-color="#4AAFFF"/>
        <stop offset="1" stop-color="#4287F6"/>
      </linearGradient>
      <linearGradient id="i-logo-sun" x2=".35" y2="1">
        <stop stop-color="#FFDA78"/>
        <stop offset="1" stop-color="#FF9950"/>
      </linearGradient>
      <linearGradient id="i-logo-mint" x2=".4" y2="1">
        <stop stop-color="#69E6CF"/>
        <stop offset="1" stop-color="#21BFAE"/>
      </linearGradient>
    </defs>
    <symbol id="i-logo" viewBox="0 0 128 128" stroke="none">
      <path fill="url(#i-logo-panel)" d="M40 7H76C83 7 84 14.5 77 16.5L70 18.5C58 22 58 37 70 40.5C83 44.3 83.2 44.5 86.5 57C90 70 104 70 107.5 58C110 50 118 52 118 60V87C118 110 107 121 84 121H40C16 121 5 110 5 86V42C5 18 16 7 40 7Z"/>
      <path fill="url(#i-logo-spark)" d="M95 7Q97 0 99 7C102.5 21 105 24 119 27.5Q126 29.5 119 31.5C105 35 102.5 38 99 52Q97 59 95 52C91.5 38 89 35 75 31.5Q68 29.5 75 27.5C89 24 91.5 21 95 7Z"/>
      <path fill="url(#i-logo-sun)" d="M114 5Q115 2 116 5C117.2 9.4 118 10.5 122.5 12Q125 13 122.5 14C118 15.5 117.2 16.6 116 21Q115 24 114 21C112.8 16.6 112 15.5 107.5 14Q105 13 107.5 12C112 10.5 112.8 9.4 114 5Z"/>
      <path transform="translate(12.4 3.45) scale(.9)" fill="url(#i-logo-mint)" d="M113 39Q114 36 115 39Q116 42.5 119.5 43.5Q122 44.5 119.5 45.5Q116 46.5 115 50Q114 53 113 50Q112 46.5 108.5 45.5Q106 44.5 108.5 43.5Q112 42.5 113 39Z"/>
      <path fill="none" stroke="white" stroke-width="11.5" stroke-linecap="round" stroke-linejoin="round" d="M30 44 53 66 30 88M64 88H93"/>
    </symbol>
    <symbol id="i-terminal" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M13 15h4"/></symbol>
    <symbol id="i-display" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></symbol>
    <symbol id="i-vnc" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 21h8M12 18v3M7 9h4M7 12h7"/></symbol>
    <symbol id="i-transfer" viewBox="0 0 24 24"><path d="M7 7h11l-3-3M17 17H6l3 3"/><path d="M18 7v4M6 17v-4"/></symbol>
    <symbol id="i-telnet" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M6.5 13h3M6.5 16h6M16 13.5v3"/></symbol>
    <symbol id="i-spark" viewBox="0 0 24 24"><path d="M12 2.5l1.9 5.2 5.2 1.9-5.2 1.9L12 16.7l-1.9-5.2L4.9 9.6l5.2-1.9z"/><path d="M18.5 16.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/></symbol>
    <symbol id="i-chart" viewBox="0 0 24 24"><path d="M3 3v18h18"/><path d="M7 15l4-5 3 3 5-7"/></symbol>
    <symbol id="i-grid" viewBox="0 0 24 24"><rect x="3" y="3" width="7.5" height="7.5" rx="1.6"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.6"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.6"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.6"/></symbol>
    <symbol id="i-folder" viewBox="0 0 24 24"><path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H10l2 2h6.5A2.5 2.5 0 0 1 21 8.5v9a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/></symbol>
    <symbol id="i-key" viewBox="0 0 24 24"><circle cx="8" cy="15" r="4"/><path d="M11 12l8-8 2 2-2 2 1.5 1.5-2 2-1.5-1.5-2.5 2.5"/></symbol>
    <symbol id="i-tabs" viewBox="0 0 24 24"><rect x="2.5" y="7" width="19" height="13" rx="2"/><path d="M6 7V5.5A2.5 2.5 0 0 1 8.5 3h9A2.5 2.5 0 0 1 20 5.5V7M2.5 12h19"/></symbol>
    <symbol id="i-shield" viewBox="0 0 24 24"><path d="M12 2.5l8 3v6c0 5-3.4 8.5-8 10-4.6-1.5-8-5-8-10v-6z"/><path d="M9 12l2 2 4-4"/></symbol>
    <symbol id="i-log" viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v5h4M9 12h6M9 16h4"/></symbol>
    <symbol id="i-archive" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="4.5" rx="1.4"/><path d="M4.5 8.5V19a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5V8.5"/><path d="M10 12.5h4"/></symbol>
    <symbol id="i-keyboard" viewBox="0 0 24 24"><rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M6.5 13.5h.01M17 13.5h.01M9 14h6"/></symbol>
    <symbol id="i-palette" viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 0 18c1.2 0 2-.9 2-2 0-1.4-1.1-1.8-1.1-2.8 0-.9.7-1.7 1.7-1.7H16a5 5 0 0 0 5-5c0-3.6-4-6.5-9-6.5z"/><circle cx="8" cy="9.5" r="1"/><circle cx="12" cy="7.5" r="1"/><circle cx="16" cy="9" r="1"/><circle cx="7.5" cy="14" r="1"/></symbol>
    <symbol id="i-github" class="solid" viewBox="0 0 24 24"><path fill="currentColor" stroke="none" d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.7c-2.78.6-3.37-1.34-3.37-1.34-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.9 1.53 2.36 1.09 2.94.83.09-.65.35-1.09.63-1.34-2.22-.25-4.55-1.11-4.55-4.94 0-1.09.39-1.98 1.03-2.68-.1-.25-.45-1.27.1-2.64 0 0 .84-.27 2.75 1.02a9.6 9.6 0 0 1 5 0c1.91-1.29 2.75-1.02 2.75-1.02.55 1.37.2 2.39.1 2.64.64.7 1.03 1.59 1.03 2.68 0 3.84-2.34 4.68-4.57 4.93.36.31.68.92.68 1.85v2.74c0 .27.18.58.69.48A10 10 0 0 0 12 2z"/></symbol>
    <symbol id="i-gitee" viewBox="0 0 24 24"><path fill="currentColor" stroke="none" d="M11.984 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.016 0zm6.09 5.333c.328 0 .593.266.592.593v1.482a.594.594 0 0 1-.593.592H9.777c-.982 0-1.778.796-1.778 1.778v5.63c0 .327.266.592.593.592h5.63c.982 0 1.778-.796 1.778-1.778v-.296a.593.593 0 0 0-.592-.593h-4.15a.592.592 0 0 1-.592-.592v-1.482a.593.593 0 0 1 .593-.592h6.815c.327 0 .593.265.593.592v3.408a4 4 0 0 1-4 4H5.926a.593.593 0 0 1-.593-.593V9.778a4.444 4.444 0 0 1 4.445-4.444h8.296Z"/></symbol>
    <symbol id="i-history" viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 4v4h4M12 7v5l3 2"/></symbol>
    <symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></symbol>
    <symbol id="i-moon" viewBox="0 0 24 24"><path d="M20 15.5A8.5 8.5 0 0 1 8.5 4a8.5 8.5 0 1 0 11.5 11.5z"/></symbol>
    <symbol id="i-globe" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.6 2.6 15 0 18M12 3c-2.6 2.6-2.6 15 0 18"/></symbol>
    <symbol id="i-download" viewBox="0 0 24 24"><path d="M12 3v12m0 0l-5-5m5 5l5-5M4 17v3h16v-3"/></symbol>
    <symbol id="i-check" viewBox="0 0 24 24"><path d="M4 12l5 5L20 6"/></symbol>
    <symbol id="i-arrow" viewBox="0 0 24 24"><path d="M5 12h14m0 0l-6-6m6 6l-6 6"/></symbol>
    <symbol id="i-doc" viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v5h4M9 12h6M9 16h6"/></symbol>
    <symbol id="i-menu" viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h16"/></symbol>
    <symbol id="i-close" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></symbol>
    <symbol id="i-refresh" viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 6.3"/><path d="M20 5v6h-6"/></symbol>
    <symbol id="i-win" viewBox="0 0 24 24"><path fill="currentColor" stroke="none" d="M2.5 4.8l8-1.1v7.2H2.5zm9.3-1.3L21 2v9.4h-9.2zM2.5 12.9h8v7.3l-8-1.1zm9.3 0H21V22l-9.2-1.3z"/></symbol>
    <symbol id="i-apple" viewBox="0 0 24 24"><path fill="currentColor" stroke="none" d="M16.7 12.5c0-2.7 2.2-4 2.3-4.1-1.2-1.8-3.2-2-3.9-2-1.6-.2-3.2 1-4 1-.8 0-2.1-1-3.5-1-1.8 0-3.5 1.1-4.4 2.7-1.9 3.2-.5 8 1.3 10.6.9 1.3 2 2.7 3.4 2.6 1.4-.1 1.9-.9 3.6-.9 1.6 0 2.1.9 3.5.9 1.5 0 2.4-1.3 3.3-2.6a11 11 0 0 0 1.5-3.1 4.8 4.8 0 0 1-3.1-4.4zM14.3 4.9c.8-1 1.3-2.3 1.2-3.6-1.1 0-2.5.7-3.3 1.7-.7.8-1.3 2.2-1.2 3.4 1.2.1 2.5-.6 3.3-1.5z"/></symbol>
    <symbol id="i-linux" viewBox="0 0 24 24"><path fill="currentColor" stroke="none" d="M12 2c-2 0-3.2 1.7-3.2 3.8 0 1.3.2 2.2-.4 3.2C7.3 10.5 6 12.4 6 15.3c0 1.1.2 2 .6 2.8-.9.8-1.4 1.7-1.4 2.7 0 1.2 1 2.2 2.6 2.2h8.4c1.6 0 2.6-1 2.6-2.2 0-1-.5-1.9-1.4-2.7.4-.8.6-1.7.6-2.8 0-2.9-1.3-4.8-2.4-6.3-.6-1-.4-1.9-.4-3.2C15.2 3.7 14 2 12 2zm-1.7 4.1a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8zm3.4 0a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8zM12 9.2c.9 0 1.7.5 2.2 1.1-.7.4-1.4.6-2.2.6s-1.5-.2-2.2-.6c.5-.6 1.3-1.1 2.2-1.1zM9.4 13a1 1 0 1 1 0 2 1 1 0 0 1 0-2zm5.2 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2z"/></symbol>
  </svg>
</template>

<script>
export default {
  name: 'IconSprite',
};
</script>
