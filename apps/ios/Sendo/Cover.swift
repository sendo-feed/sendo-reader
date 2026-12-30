import SwiftUI

// 正方形の挿絵の中央を本文の横長の窓にも使う。外部の画像は読み込まない。
struct Cover: View {
    let artwork: Story.Artwork

    var body: some View {
        Canvas { context, size in
            let side = max(size.width, size.height)
            context.translateBy(x: (size.width - side) / 2, y: (size.height - side) / 2)
            context.scaleBy(x: side / 100, y: side / 100)
            func paint(_ rgb: Int) -> Color {
                Color(red: Double(rgb >> 16) / 255, green: Double((rgb >> 8) & 255) / 255,
                      blue: Double(rgb & 255) / 255)
            }
            func block(_ rgb: Int, _ x: CGFloat = 0, _ y: CGFloat = 0,
                       _ width: CGFloat = 100, _ height: CGFloat = 100) {
                context.fill(Path(CGRect(x: x, y: y, width: width, height: height)),
                             with: .color(paint(rgb)))
            }
            func circle(_ rgb: Int, _ x: CGFloat, _ y: CGFloat, _ r: CGFloat) {
                let rect = CGRect(x: x - r, y: y - r, width: 2 * r, height: 2 * r)
                context.fill(Path(ellipseIn: rect), with: .color(paint(rgb)))
            }
            func shape(_ rgb: Int, _ points: [(CGFloat, CGFloat)]) {
                var path = Path()
                for (i, p) in points.enumerated() {
                    let point = CGPoint(x: p.0, y: p.1)
                    if i == 0 { path.move(to: point) } else { path.addLine(to: point) }
                }
                path.closeSubpath()
                context.fill(path, with: .color(paint(rgb)))
            }
            switch artwork {
            case .coast:
                block(0xffbb94)
                circle(0xfff1c4, 62, 43, 13)
                shape(0xbb7270, [(0,43),(15,40),(24,46),(33,44),(58,54),(0,60)])
                block(0x257883, 0, 53)
                for i in 0..<9 {
                    let w = CGFloat(16 - i)
                    block(0xffd19a, 62 - w / 2 + CGFloat(i % 3) - 1, 54 + CGFloat(i) * 3, w, 1)
                }
                shape(0x143d48, [(0,47),(15,51),(31,64),(44,69),(0,82)])
                shape(0x0c303e, [(0,83),(55,73),(83,64),(100,53),(100,100),(0,100)])
                block(0xf4dab6, 12, 58, 9, 6)
                shape(0x903c33, [(10,58),(16,54),(23,58)])
            case .house:
                block(0x8dbec3)
                block(0x365c50, 0, 63)
                shape(0xffedce, [(0,48),(43,28),(43,82),(0,93)])
                shape(0xc5794f, [(43,28),(100,44),(100,97),(43,82)])
                shape(0x92503a, [(43,28),(87,63),(100,67),(100,44)])
                block(0x55352a, 53, 52, 25, 32)
                block(0xeec090, 56, 55, 20, 27)
                block(0x55352a, 65, 53, 1, 32)
                block(0x362f29, 17, 54, 14, 28)
                block(0x63422f, 87, 50, 2, 48)
                circle(0x1f5146, 89, 44, 12)
                circle(0x397669, 97, 39, 12)
            case .sound:
                block(0xf48855)
                for i in 0..<12 {
                    circle(0x211d33, 43, 54, 43 - CGFloat(i) * 2)
                    circle(0x373045, 43, 54, 41.5 - CGFloat(i) * 2)
                }
                circle(0xffd48b, 43, 54, 16)
                circle(0xe25b42, 43, 54, 10)
                circle(0x24192f, 43, 54, 2)
                shape(0xfff6df, [(91,0),(94,0),(90,43),(69,67),(66,64),(87,42)])
                shape(0x24192f, [(69,59),(74,63),(66,72),(61,68)])
            case .moon:
                block(0x20254d)
                for i in 0..<33 {
                    circle(0xffedcc, CGFloat((i * 37) % 99), CGFloat((i * 23) % 61), 0.55)
                }
                circle(0xffdb95, 40, 48, 15)
                shape(0x63619a, [(0,48),(14,50),(40,61),(78,43),(100,57),(100,100),(0,100)])
                shape(0x373468, [(0,57),(32,65),(65,57),(100,62),(100,100),(0,100)])
                shape(0x111735, [(0,82),(35,73),(83,65),(100,58),(100,100),(0,100)])
            case .type:
                block(0xefe4ce)
                circle(0xef5539, 73, 31, 22)
                let glyph = Text("あ").font(.system(size: 68, weight: .bold, design: .serif))
                    .foregroundColor(paint(0x192d35))
                context.draw(glyph, at: CGPoint(x: 46, y: 51))
            case .hills:
                block(0xf1dda5)
                circle(0xec925c, 68, 37, 11)
                shape(0x699284, [(0,60),(27,33),(39,47),(47,41),(100,69),(100,100),(0,100)])
                shape(0xfdf3da, [(17,43),(27,33),(38,46),(28,41),(25,45),(24,41)])
                shape(0x377165, [(0,52),(51,65),(100,44),(100,100),(0,100)])
                shape(0x164941, [(0,62),(65,74),(100,63),(100,100),(0,100)])
            }
        }
        .accessibilityHidden(true)
    }
}
