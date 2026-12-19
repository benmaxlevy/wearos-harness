# Add project specific ProGuard rules here.

# ONNX Runtime JNI bindings and reflective callbacks.
-keep class ai.onnxruntime.** { *; }
-keepclassmembers class ai.onnxruntime.** { *; }
-dontwarn ai.onnxruntime.**
