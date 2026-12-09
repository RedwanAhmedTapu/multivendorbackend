import sharp from "sharp";
import fs from "fs";
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000">
<rect width="800" height="1000" fill="#dfe9f2"/>
<ellipse cx="400" cy="330" rx="150" ry="190" fill="#e8b98a"/>
<rect x="330" y="140" width="140" height="60" rx="30" fill="#4a3524"/>
<rect x="250" y="480" width="300" height="420" rx="40" fill="#33475B"/>
<text x="400" y="940" font-family="sans-serif" font-size="30" fill="#445" text-anchor="middle">TEST USER PHOTO</text>
</svg>`;
await sharp(Buffer.from(svg)).png().toFile("_tryon_face.png");
console.log("wrote _tryon_face.png");
