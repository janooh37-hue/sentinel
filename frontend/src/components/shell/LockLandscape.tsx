// A single panorama spans both columns. Its colours switch with local daylight.
export function LockLandscape(): React.JSX.Element {
  return (
    <div className="lock-landscape" aria-hidden="true">
      <div className="lock-sun" />
      <svg viewBox="0 0 1600 280" preserveAspectRatio="none" focusable="false">
        <path fill="var(--far)" d="M0 54 130 121 187 92 254 122 362 85 460 131 532 111 575 116 684 70 726 83 781 67 936 129 1157 39 1310 102 1478 56 1600 95V280H0Z" />
        <path fill="var(--middle)" d="M0 72 125 100 182 134 259 128 390 165 481 135 504 138 599 107 709 147 876 115 1042 169 1165 101 1237 94 1342 71 1418 82 1600 10V280H0Z" />
        <path fill="var(--near)" d="M0 21 69 39 151 81 192 89 274 141 392 172 501 193 626 176 777 138 865 144 947 125 992 136 1083 163 1245 147 1318 115 1379 124 1535 69 1600 73V280H0Z" />
        <path fill="var(--rock)" d="M0 132 72 157 95 152 192 195 322 222 555 192 637 157 682 158 712 136 756 129 776 110 808 102 865 102 902 116 934 109 985 133 1072 140 1180 163 1350 180 1600 102V280H0Z" />
        <path fill="var(--rock)" d="M793 108 795 66H792V50H799V55H805V50H812V55H818V50H825V66H822L823 80H846V71H844V60H850V64H855V60H861V64H866V60H872V71H870L872 108Z" />
        <path stroke="var(--lamp)" strokeWidth="3" d="M804 72v6m9-6v6m42 0v6m6-6v6" />
        <path fill="#0a1b30" d="M0 141C166 182 303 259 505 226S745 162 978 206 1330 182 1600 118V280H0Z" />
        <path fill="#071629" d="M0 228Q179 203 358 239T780 246Q913 216 1129 230T1600 190V280H0Z" />
      </svg>
    </div>
  )
}
