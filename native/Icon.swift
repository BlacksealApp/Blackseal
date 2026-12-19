import AppKit
let dir = "build/Blackseal.iconset"
try FileManager.default.createDirectory(atPath:dir,withIntermediateDirectories:true)
let seal = NSImage(contentsOfFile:"ui/assets/icon-light.svg")!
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
