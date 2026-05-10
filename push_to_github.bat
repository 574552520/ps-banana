@echo off
echo ================================
echo  Pushing eb_bridge to GitHub...
echo ================================
cd /d D:\eb_bridge
git init
git config user.email "junshaonan@outlook.com"
git config user.name "junshaonan-spec"
git add .
git commit -m "v1.0.0: initial release"
git branch -M main
git remote remove origin 2>nul
git remote add origin https://github.com/junshaonan-spec/eb_bridge.git
git push -u origin main
echo.
echo ================================
echo  Pushing Erect-Banana to GitHub...
echo ================================
cd /d C:\Users\junsh\Desktop\Erect_Banana
git init
git config user.email "junshaonan@outlook.com"
git config user.name "junshaonan-spec"
git add .
git commit -m "v1.0.0: initial release"
git branch -M main
git remote remove origin 2>nul
git remote add origin https://github.com/junshaonan-spec/Erect-Banana.git
git push -u origin main
echo.
echo ================================
echo  Done! Both repos pushed.
echo ================================
pause
