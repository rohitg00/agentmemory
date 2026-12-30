const scenes = {
  agents: (
    <>
      <circle cx="216" cy="76" r="53" fill="var(--accent)" />
      <path d="M232 46h48v3h-48ZM249 54h31v2h-31Z" fill="var(--bg)" />
      <path d="M105 17a38 38 0 0 0 0 55l3-3a34 34 0 0 1 0-49ZM113 25a27 27 0 0 0 0 39l3-3a23 23 0 0 1 0-33ZM157 17a38 38 0 0 1 0 55l-3-3a34 34 0 0 0 0-49ZM149 25a27 27 0 0 1 0 39l-3-3a23 23 0 0 0 0-33Z" fill="var(--accent)" />
      <path d="M86 120l12-35h9l-13 35Zm72 2-6-37h9l8 37ZM128 58V44h6v14ZM93 69l38-18 38 18h-9v14h14v7H88v-7h14V69Zm6 25 7-3 58 39-2 8Zm58-2 5 5-66 41-5-5Z" />
      <path d="M108 70h11v11h-11Zm16 0h14v11h-14Zm19 0h11v11h-11Z" fill="var(--bg)" />
      <circle cx="131" cy="42" r="6" fill="var(--accent)" />
      <path d="M0 144l38-12 22-2 21-9 27-3 15-7 42 7 15-4 22 10 10-19-6 3 11-20 11 20-6-3 10 17 5 1 8-12-4 2 9-19 9 19-4-2 10 20 35 13Z" />
      <path d="M22 66q12-6 21 0 1-10 18-15-13 8-15 21-12-7-24-6Zm33-23q6-4 13-1 2-6 12-8-10 6-10 13-7-5-15-4Z" />
    </>
  ),
  relay: (
    <>
      <circle cx="155" cy="71" r="57" fill="var(--accent)" />
      <path d="M85 42h56v3H85Zm4 8h29v2H89Zm96 8h48v3h-48Z" fill="var(--bg)" />
      <path d="M0 144l36-17 9-10 14-1 9-18h25l-20 20-4 12-19 14Zm300 0-36-15-14-1-17-30h-27l10 15 2 12 8 6 12 13Z" />
      <path d="M75 35h8v76h-8ZM217 35h8v76h-8ZM44 94h212v8H44Z" />
      <path d="M20 96Q53 88 78 34h3q26 49 69 49t69-49h3q25 54 58 62h-8q-33-12-52-55-27 46-70 46T80 41Q59 84 26 96Z" />
      <path d="M51 79h2v17h-2Zm12-14h2v31h-2Zm28-10h2v41h-2Zm14 14h2v27h-2Zm14 8h2v19h-2Zm14 5h2v14h-2Zm32 0h2v14h-2Zm14-5h2v19h-2Zm14-8h2v27h-2Zm14-14h2v41h-2Zm28 10h2v31h-2Zm12 14h2v17h-2Z" />
      <path d="M107 107h98l-4 4h-94ZM96 115h119v17H96Z" fill="var(--bg)" />
      <path d="M97 118h103l-11 4h-82Zm20 11h67l-12 3h-44ZM139 138h19l-8 2Z" fill="var(--accent)" />
      <path d="M231 19q11-3 18 2 3-9 19-12-12 5-17 18-8-8-20-8Z" />
    </>
  ),
  signal: (
    <>
      <circle cx="208" cy="57" r="49" fill="var(--accent)" />
      <circle cx="226" cy="40" r="40" fill="var(--bg)" />
      <path d="M216 80h48v3h-48Zm19 7h25v2h-25Z" fill="var(--bg)" />
      <path d="M53 90l13-6 3 7-13 6ZM65 80l33-15 8 18-33 15ZM94 59l80-37 14 32-79 37ZM174 17l11-5 19 42-11 5Z" />
      <path d="M106 59l59-27-53 28-5 3Zm66-24 4 9-1-11Z" fill="var(--bg)" />
      <path d="M123 80h21v8h-21Zm6 6h8v53h-8Zm-4-2 7 4-38 55h-10Zm13 4 6-5 39 60h-10ZM0 144l49-5 19-6 54 1 16-3 44 4 9-2 30 6 36 1 43 4Z" />
      <circle cx="133" cy="83" r="6" fill="var(--accent)" />
      <path d="M68 17q0 13 12 13-12 0-12 13 0-13-12-13 12 0 12-13Zm-27 29q0 8 8 8-8 0-8 8 0-8-8-8 8 0 8-8Zm201 55q0 10 10 10-10 0-10 10 0-10-10-10 10 0 10-10Zm30-69q0 8 8 8-8 0-8 8 0-8-8-8 8 0 8-8Z" />
    </>
  ),
  stack: (
    <>
      <path d="M57 93l93-44 93 44v10l-93 42-93-42Z" />
      <path d="M70 93l80-37 80 37-80 37Z" fill="var(--bg)" />
      <path d="M57 69l93-43 93 43v10l-93 42-93-42Z" />
      <path d="M70 69l80-37 80 37-80 37Z" fill="var(--bg)" />
      <path d="M57 46l93-43 93 43v10l-93 42-93-42Z" />
      <path d="M70 46l80-37 80 37-80 37Z" fill="var(--accent)" />
      <path d="M119 49l29-26 9 17 10-4 17 8-31 15Z" />
      <path d="M148 23l-4 17 5-5-5 12 13-7Z" fill="var(--bg)" />
      <path d="M32 83q0 10 10 10-10 0-10 10 0-10-10-10 10 0 10-10Zm224-65q0 12 12 12-12 0-12 12 0-12-12-12 12 0 12-12Zm21 37q0 6 6 6-6 0-6 6 0-6-6-6 6 0 6-6Z" />
    </>
  ),
  private: (
    <>
      <circle cx="102" cy="77" r="58" fill="var(--accent)" />
      <path d="M28 50h60v3H28Zm1 8h39v2H29Z" fill="var(--bg)" />
      <path d="M0 144l27-7 11-8 25-4 10-19-7 4 13-27 13 27-7-4 13 18 50 13 62-12 6-11-6 3 12-23 12 23-6-3 5 10 10-19-7 3 16-30 15 30-7-3 11 23 29 16Z" />
      <path d="M150 8Q176 26 215 32C215 100 196 130 150 148 103 128 85 96 85 32Q123 26 150 8Z" fill="var(--bg)" />
      <path d="M150 14Q175 31 209 36C209 99 189 124 150 142 110 124 91 99 91 36Q125 31 150 14Z" />
      <path d="M150 24Q173 39 199 43C199 92 185 112 150 132Z" fill="var(--accent)" />
      <path d="M145 78a15 15 0 1 1 10 0l6 23h-22Z" fill="var(--bg)" />
      <path d="M219 26q10-4 18 1 3-10 18-12-13 5-16 18-6-7-20-7Zm34 23q7-3 13-1 2-7 12-9-9 5-10 14-6-5-15-4Z" />
    </>
  ),
  history: (
    <>
      <circle cx="104" cy="76" r="62" fill="var(--accent)" />
      <path d="M23 48h62v3H23Zm4 8h38v2H27Z" fill="var(--bg)" />
      <path d="M93 30H222V126L208 144H78L93 125Z" />
      <path d="M99 42H216V121Q216 132 179 132H92L99 120Z" fill="var(--bg)" />
      <path d="M99 36H216V59H99Z" fill="var(--accent)" />
      <path d="M116 12a5 5 0 0 1 10 0v32a5 5 0 0 1-10 0Zm37 0a5 5 0 0 1 10 0v32a5 5 0 0 1-10 0Zm37 0a5 5 0 0 1 10 0v32a5 5 0 0 1-10 0Z" />
      <path d="M127 93l8-9 15 14 31-33 9 8-39 42Z" />
      <path d="M87 119h123q-3 17-15 21H78Q87 132 87 119Z" />
      <path d="M92 124h109l-7 10H86Z" fill="var(--bg)" />
      <path d="M233 67h50v3h-50Zm0 10h33v3h-33ZM15 97h56v3H15Zm21 10h35v3H36Z" />
    </>
  ),
  contact: (
    <>
      <circle cx="174" cy="76" r="64" fill="var(--accent)" />
      <path d="M105 38h52v3h-52Zm-5 8h29v2h-29Zm101 54h42v3h-42Z" fill="var(--bg)" />
      <path d="M8 121C25 106 48 104 60 113C74 125 61 141 52 130C39 113 72 83 122 98L120 102C72 87 44 113 55 128C60 134 68 124 58 115C49 108 26 109 8 124Z" />
      <path d="M47 73L268 8L197 135L147 108L119 138L114 91Z" />
      <path d="M66 73L254 16L115 86ZM134 94L255 18L195 128Z" fill="var(--bg)" />
      <path d="M120 89L211 42L130 91L123 122Z" fill="var(--accent)" />
      <path d="M133 100l9 5-14 15Z" fill="var(--bg)" />
      <path d="M58 47h43v3H58Zm-26 9h39v2H32Zm185 75h61v3h-61Zm14-9h27v2h-27Z" />
    </>
  ),
};

export type Illustration = keyof typeof scenes;

export function GuideArt({ illustration }: { illustration: Illustration }) {
  return (
    <svg width="100%" viewBox="0 0 300 148" aria-hidden="true" fill="var(--ink)">
      {scenes[illustration]}
    </svg>
  );
}
