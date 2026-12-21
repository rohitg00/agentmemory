// Keep the print textures in the artwork so the card needs no external image requests.
const landscape = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="sun" x2="0" y2="1">
      <stop stop-color="#ff690b"/><stop offset="1" stop-color="#ffb45e"/>
    </linearGradient>
    <pattern id="grain" width="5" height="5" patternUnits="userSpaceOnUse">
      <path fill="#181917" d="M0 0h2v2H0zM3 3h1.5v1.5H3z"/>
    </pattern>
    <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse">
      <path stroke="#ff8d39" stroke-width="1.4" d="M-1 1l2-2M0 6l6-6M5 7l2-2"/>
    </pattern>
    <path id="fir" d="M-2 4v-25l-15 6 5-8-10 3 14-13-9 3 10-15-10 5 10-16-8 3 10-17-6 3 8-19 3-23 4 22 8 19-7-3 12 18-9-3 12 17-11-5 10 13-8-2 15 14-12-3 5 8-16-6V4z"/>
    <g id="pines">
      <use xlink:href="#fir" transform="translate(1 0) scale(.64)"/>
      <use xlink:href="#fir" transform="translate(20 4) scale(.48)"/>
      <use xlink:href="#fir" transform="translate(37 0)"/>
      <use xlink:href="#fir" transform="translate(57 2) scale(.68)"/>
      <use xlink:href="#fir" transform="translate(80 1) scale(.89)"/>
      <use xlink:href="#fir" transform="translate(98 1) scale(.48)"/>
    </g>
    <path id="peaks" d="M0 522L39 507 76 517 109 500 121 503 161 468 214 492 236 483 282 513 342 529 401 495 414 502 461 475 496 484 518 475 535 489 604 505 684 453 718 462 739 442 756 448 783 407 805 393 835 355 875 377 896 375 932 401 1066 368 1099 322 1125 311 1160 267 1184 279 1200 265V630H0Z"/>
    <path id="ridge" d="M0 500L94 553 215 531 254 549 338 554 425 571 500 539 586 548 681 511 723 514 756 491 822 464 865 431 909 424 941 379 1004 377 1030 398 1075 410 1106 402 1135 412 1200 380V630H0Z"/>
    <path id="foothills" d="M0 556l73-27 87 18 25-9 121 18 117-33 54-1 104-40 68 9 78-19 75-26 88-6 58-22 78-22 70-33 24 4 80-34v297H0Z"/>
  </defs>
  <g stroke="#ff7a17" fill="none">
    <path stroke-dasharray="2 7" opacity=".62" d="M748 203h452M1178 304H825M1066 92v257M825 156v155M925 97v111"/>
    <path d="M819 203h12m-6-6v12m235-93h12m-6-6v12"/>
  </g>
  <circle cx="1015" cy="259" r="138" fill="url(#sun)"/>
  <circle cx="1015" cy="259" r="138" fill="url(#grain)"/>
  <path fill="#181917" d="M865 226h70v3h-70zm201-35h94v2h-94zm-24 73h125v4h-125zm-182 34h123v3H860zm144 21h165v8h-165z"/>
  <path d="M784 263q13-4 23 8 2-11 18-15m-14-19q10-3 16 5 3-7 12-9m-6 34q8-1 11 5 2-6 10-8" fill="none" stroke="#efece4" stroke-width="2"/>
  <use xlink:href="#peaks" fill="#542b15"/>
  <use xlink:href="#peaks" fill="url(#hatch)"/>
  <path fill="#181917" d="M835 355l-31 56 30-37 26 21-17-27 23 15zm325-88-46 63 43-41 19 18-12-30zM161 468l-16 33 15-19 21 8z"/>
  <use xlink:href="#foothills" fill="#f87921"/>
  <use xlink:href="#foothills" fill="url(#grain)"/>
  <g transform="translate(971 379) scale(1.55)" fill="#301d14">
    <path fill="none" stroke="#301d14" stroke-width="5" d="M-24 1l8-62M24 1l-8-62M0 0v-62"/>
    <path fill="none" stroke="#301d14" stroke-width="2.6" d="M-23 0l43-32h-40L23 0M-20-32l35-28M20-32l-35-28M-18-60l-21 27h18L-40-6"/>
    <path d="M-29-63h58v6h-58zM-19-63v-20h38v20zm-8-20 21-12H6l21 12v2h-54z"/>
    <path fill="#ffe9be" d="M-15-78h7v10h-7zm11 0h7v10h-7zm11 0h8v10H7z"/>
    <path stroke="#301d14" stroke-width="2" d="M0-93v-28M-4-106H4"/>
    <circle cy="-121" r="3.5"/>
    <path stroke="#301d14" stroke-linecap="round" fill="none" stroke-width="2" d="M-9-128q-6 7 0 14M9-128q6 7 0 14M-15-133q-10 12 0 24M15-133q10 12 0 24"/>
  </g>
  <g fill="#933c16">
    <use xlink:href="#pines" transform="translate(798 481) skewY(-22) scale(.77)"/>
    <use xlink:href="#pines" transform="translate(1034 419) scale(.74)"/>
    <use xlink:href="#ridge"/>
  </g>
  <use xlink:href="#ridge" fill="url(#grain)"/>
  <g fill="#2e1e18">
    <path d="M0 538l147 49 137-17 89 22 193-21 81 13 78-24 85 13 99-52 79-13 64-42 60-4 88-77v245H0Z"/>
    <use xlink:href="#pines" transform="translate(0 551) skewY(17) scale(.88)"/>
    <use xlink:href="#pines" transform="translate(649 586) skewY(-10) scale(.61)"/>
    <use xlink:href="#pines" transform="translate(812 578) skewY(-26) scale(.96)"/>
    <use xlink:href="#pines" transform="translate(975 537) skewY(-24) scale(1.06)"/>
    <use xlink:href="#pines" transform="translate(1075 507) skewY(-26) scale(1.65)"/>
  </g>
  <g fill="#111412">
    <path d="M0 576l201 33 145-8 249 29 284-7 204-58 117-58v123H0Z"/>
    <use xlink:href="#pines" transform="translate(-22 600) scale(1.18)"/>
    <use xlink:href="#pines" transform="translate(86 616) scale(.68)"/>
    <use xlink:href="#pines" transform="translate(940 634) skewY(-19) scale(1.4)"/>
    <use xlink:href="#pines" transform="translate(1094 581) skewY(-14) scale(2.35)"/>
  </g>
</svg>`;

export const OG_HORIZON = `data:image/svg+xml;base64,${Buffer.from(landscape).toString("base64")}`;
