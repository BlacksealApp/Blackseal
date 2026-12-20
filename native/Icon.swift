import AppKit
let dir = "build/Blackseal.iconset"
try FileManager.default.createDirectory(atPath:dir,withIntermediateDirectories:true)
let source = try String(contentsOfFile:"ui/assets/icon.svg",encoding:.utf8)
let seal = NSImage(contentsOfFile:"ui/assets/icon.svg")!
for size in [16,32,128,256,512] {
 for scale in [1,2] {
    let n=size*scale
    let rep=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:n,pixelsHigh:n,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current=NSGraphicsContext(bitmapImageRep:rep)
    let t=NSAffineTransform();t.scale(by:CGFloat(n)/1024);t.concat()
    let rect=NSRect(x:50,y:50,width:924,height:924)
    seal.draw(in:rect)
    NSGraphicsContext.restoreGraphicsState()
    let name="icon_\(size)x\(size)"+(scale==2 ? "@2x":"")+".png"
    try rep.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:dir+"/"+name))
 }
}

let windows = "build/Blackseal.windows"
try FileManager.default.createDirectory(atPath:windows,withIntermediateDirectories:true)
let border = try NSRegularExpression(pattern:"<path d=\"M 154 120[^>]*/>")
let portrait = border.stringByReplacingMatches(in:source,range:NSRange(source.startIndex...,in:source),withTemplate:"")
 .replacingOccurrences(of:"translate(512 512) scale(1.25) translate(-770 -512)",with:"translate(512 512) scale(1.86) translate(-784 -510)")
for size in [16,20,24,32,40,48,64,96,128,256] {
 let weight = size <= 24 ? "24" : size <= 48 ? "18" : "11"
 let art = size <= 64 ? portrait.replacingOccurrences(of:"stroke-width=\"8\"",with:"stroke-width=\"\(weight)\"") : source
 let image = NSImage(data:art.data(using:.utf8)!)!
 let rep=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:size,pixelsHigh:size,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
 NSGraphicsContext.saveGraphicsState()
 NSGraphicsContext.current=NSGraphicsContext(bitmapImageRep:rep)
 NSGraphicsContext.current!.imageInterpolation = .high
 image.draw(in:NSRect(x:0,y:0,width:size,height:size))
 NSGraphicsContext.restoreGraphicsState()
 try rep.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:windows+"/\(size).png"))
}
