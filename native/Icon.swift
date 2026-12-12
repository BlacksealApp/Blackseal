import AppKit
let dir = "build/Blackseal.iconset"
try FileManager.default.createDirectory(atPath:dir,withIntermediateDirectories:true)
let seal = NSImage(contentsOfFile:"design/seal.svg")!
for size in [16,32,128,256,512] {
 for scale in [1,2] {
    let n=size*scale
    let rep=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:n,pixelsHigh:n,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current=NSGraphicsContext(bitmapImageRep:rep)
    let t=NSAffineTransform();t.scale(by:CGFloat(n)/1024);t.concat()
    let rect=NSRect(x:50,y:50,width:924,height:924)
    let shape=NSBezierPath(roundedRect:rect,xRadius:210,yRadius:210)
    NSGradient(starting:NSColor(calibratedRed:0.21,green:0.18,blue:0.2,alpha:1),ending:NSColor(calibratedRed:0.04,green:0.04,blue:0.055,alpha:1))!.draw(in:shape,angle:-70)
    NSColor(calibratedWhite:0.5,alpha:0.45).setStroke();shape.lineWidth=6;shape.stroke()
    seal.draw(in:NSRect(x:142,y:142,width:740,height:740))
    NSGraphicsContext.restoreGraphicsState()
    let name="icon_\(size)x\(size)"+(scale==2 ? "@2x":"")+".png"
    try rep.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:dir+"/"+name))
 }
}
