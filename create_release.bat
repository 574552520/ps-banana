@echo off

echo ================================
echo  Pushing latest changes...
echo ================================
cd /d C:\Users\junsh\Desktop\Erect_Banana
git add .
git commit -m "chore: add plugin icons for packaging"
git push

echo.
echo ================================
echo  Creating eb_bridge v1.0.0 Release
echo ================================
cd /d D:\eb_bridge
gh release create v1.0.0 "target\release\eb_bridge.exe" --title "v1.0.0" --notes "Local WebSocket bridge for Erect Banana plugin. Run eb_bridge.exe directly; use --proxy none if you don't need a proxy." --repo junshaonan-spec/eb_bridge

echo.
echo ================================
echo  Creating Erect-Banana v1.0.0 Release
echo ================================
cd /d C:\Users\junsh\Desktop\Erect_Banana
gh release create v1.0.0 "com.user.erectbanana.edit_PS.ccx" --title "v1.0.0" --notes "Erect Banana v1.0.0 - AI generative fill Photoshop plugin. Double-click the .ccx to install. Requires eb_bridge.exe running locally and a Gemini API key." --repo junshaonan-spec/Erect-Banana

echo.
echo ================================
echo  All done!
echo ================================
pause
