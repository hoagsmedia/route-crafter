import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

let size=1024
let space=CGColorSpaceCreateDeviceRGB()
let context=CGContext(data:nil,width:size,height:size,bitsPerComponent:8,bytesPerRow:size*4,space:space,bitmapInfo:CGImageAlphaInfo.noneSkipLast.rawValue)!
context.setFillColor(CGColor(red:23/255,green:62/255,blue:54/255,alpha:1));context.fill(CGRect(x:0,y:0,width:size,height:size))
context.scaleBy(x:8,y:8)
context.setStrokeColor(CGColor(red:222/255,green:240/255,blue:132/255,alpha:1));context.setLineWidth(7);context.setLineJoin(.round)
context.move(to:CGPoint(x:22,y:32));context.addLine(to:CGPoint(x:57,y:100));context.addLine(to:CGPoint(x:74,y:69));context.addLine(to:CGPoint(x:85,y:83));context.addLine(to:CGPoint(x:111,y:32));context.closePath();context.strokePath()
context.setLineWidth(5);context.move(to:CGPoint(x:42,y:71));context.addLine(to:CGPoint(x:57,y:59));context.addLine(to:CGPoint(x:70,y:72));context.strokePath()
let path=URL(fileURLWithPath:FileManager.default.currentDirectoryPath).appendingPathComponent("ios/RouteCrafter/Assets.xcassets/AppIcon.appiconset/AppIcon.png")
try FileManager.default.createDirectory(at:path.deletingLastPathComponent(),withIntermediateDirectories:true)
let destination=CGImageDestinationCreateWithURL(path as CFURL,UTType.png.identifier as CFString,1,nil)!
CGImageDestinationAddImage(destination,context.makeImage()!,nil)
guard CGImageDestinationFinalize(destination) else { fatalError("Could not generate app icon") }
print("Generated opaque 1024 × 1024 AppIcon.png")
