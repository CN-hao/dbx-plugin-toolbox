package schemadiff

import (
	"fmt"
	"runtime"
	"syscall"
	"unsafe"
)

var (
	pickerOLE        = syscall.NewLazyDLL("ole32.dll")
	pickerInit       = pickerOLE.NewProc("CoInitializeEx")
	pickerUninit     = pickerOLE.NewProc("CoUninitialize")
	pickerCreate     = pickerOLE.NewProc("CoCreateInstance")
	pickerFree       = pickerOLE.NewProc("CoTaskMemFree")
	pickerForeground = syscall.NewLazyDLL("user32.dll").NewProc("GetForegroundWindow")
)

type pickerGUID struct {
	Data1        uint32
	Data2, Data3 uint16
	Data4        [8]byte
}

// 索引包含 IUnknown 和所有继承接口的方法，遵循 Windows COM 的 ABI 顺序。
const (
	pickerRelease         = 2
	pickerShow            = 3
	pickerSetFileTypes    = 4
	pickerSetOptions      = 9
	pickerGetOptions      = 10
	pickerSetTitle        = 17
	pickerGetResults      = 27
	pickerArrayCount      = 7
	pickerArrayItem       = 8
	pickerItemDisplayName = 5
)

type pickerObject struct{ vtable *[29]uintptr }

//go:uintptrescapes
func (object *pickerObject) call(method int, args ...uintptr) uintptr {
	params := append([]uintptr{uintptr(unsafe.Pointer(object))}, args...)
	result, _, _ := syscall.SyscallN(object.vtable[method], params...)
	runtime.KeepAlive(object)
	return result
}

func pickerError(operation string, result uintptr) error {
	if int32(result) < 0 {
		return fmt.Errorf("%s失败（HRESULT 0x%08X）", operation, uint32(result))
	}
	return nil
}

func pickSourceDirectory() (string, error) {
	paths, err := openSourceDialog(true)
	if err != nil || len(paths) == 0 {
		return "", err
	}
	return paths[0], nil
}

func pickSourceFiles() ([]string, error) { return openSourceDialog(false) }

func openSourceDialog(folder bool) ([]string, error) {
	// COM 对话框的创建、显示及资源释放必须在同一 STA 线程执行。
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	result, _, _ := pickerInit.Call(0, 2) // COINIT_APARTMENTTHREADED
	if err := pickerError("初始化文件选择器", result); err != nil {
		return nil, err
	}
	defer pickerUninit.Call()
	classID := pickerGUID{0xDC1C5A9C, 0xE88A, 0x4DDE, [8]byte{0xA5, 0xA1, 0x60, 0xF8, 0x2A, 0x20, 0xAE, 0xF7}}
	interfaceID := pickerGUID{0xD57C7288, 0xD4AD, 0x4768, [8]byte{0xBE, 0x02, 0x9D, 0x96, 0x95, 0x32, 0xD9, 0x60}}
	var dialog *pickerObject
	result, _, _ = pickerCreate.Call(uintptr(unsafe.Pointer(&classID)), 0, 1, uintptr(unsafe.Pointer(&interfaceID)), uintptr(unsafe.Pointer(&dialog)))
	if err := pickerError("创建文件选择框", result); err != nil {
		return nil, err
	}
	defer dialog.call(pickerRelease)
	var options uint32
	if err := pickerError("读取选择框选项", dialog.call(pickerGetOptions, uintptr(unsafe.Pointer(&options)))); err != nil {
		return nil, err
	}
	options |= 0x40 | 0x800 | 0x8 // FOS_FORCEFILESYSTEM、FOS_PATHMUSTEXIST、FOS_NOCHANGEDIR
	title := "选择关联的 SQL 文件"
	if folder {
		options |= 0x20 // FOS_PICKFOLDERS
		title = "选择 SQL 来源目录"
	} else {
		options |= 0x200 | 0x1000 // FOS_ALLOWMULTISELECT、FOS_FILEMUSTEXIST
		name, _ := syscall.UTF16PtrFromString("SQL 文件 (*.sql)")
		pattern, _ := syscall.UTF16PtrFromString("*.sql")
		filter := struct{ name, pattern *uint16 }{name, pattern}
		result = dialog.call(pickerSetFileTypes, 1, uintptr(unsafe.Pointer(&filter)))
		runtime.KeepAlive(filter)
		if err := pickerError("设置 SQL 文件过滤", result); err != nil {
			return nil, err
		}
	}
	if err := pickerError("设置选择框选项", dialog.call(pickerSetOptions, uintptr(options))); err != nil {
		return nil, err
	}
	titleText, _ := syscall.UTF16PtrFromString(title)
	result = dialog.call(pickerSetTitle, uintptr(unsafe.Pointer(titleText)))
	runtime.KeepAlive(titleText)
	if err := pickerError("设置选择框标题", result); err != nil {
		return nil, err
	}
	owner, _, _ := pickerForeground.Call()
	result = dialog.call(pickerShow, owner)
	if uint32(result) == 0x800704C7 {
		return nil, nil
	} // 用户取消。
	if err := pickerError("显示文件选择框", result); err != nil {
		return nil, err
	}
	var items *pickerObject
	if err := pickerError("读取选择结果", dialog.call(pickerGetResults, uintptr(unsafe.Pointer(&items)))); err != nil {
		return nil, err
	}
	defer items.call(pickerRelease)
	var count uint32
	if err := pickerError("读取文件数量", items.call(pickerArrayCount, uintptr(unsafe.Pointer(&count)))); err != nil {
		return nil, err
	}
	if count > 1000 {
		return nil, fmt.Errorf("最多关联 1000 个 SQL 文件")
	}
	paths := make([]string, 0, count)
	for index := uint32(0); index < count; index++ {
		var item *pickerObject
		if err := pickerError("读取所选文件", items.call(pickerArrayItem, uintptr(index), uintptr(unsafe.Pointer(&item)))); err != nil {
			return nil, err
		}
		path, err := selectedSourcePath(item)
		item.call(pickerRelease)
		if err != nil {
			return nil, err
		}
		paths = append(paths, path)
	}
	return paths, nil
}

func selectedSourcePath(item *pickerObject) (string, error) {
	var text *uint16
	result := item.call(pickerItemDisplayName, 0x80058000, uintptr(unsafe.Pointer(&text))) // SIGDN_FILESYSPATH
	if err := pickerError("读取本地路径", result); err != nil {
		return "", err
	}
	if text == nil {
		return "", fmt.Errorf("选择结果不包含本地路径")
	}
	defer pickerFree.Call(uintptr(unsafe.Pointer(text)))
	for length := 0; length < 32768; length++ {
		if *(*uint16)(unsafe.Add(unsafe.Pointer(text), length*2)) == 0 {
			return syscall.UTF16ToString(unsafe.Slice(text, length)), nil
		}
	}
	return "", fmt.Errorf("所选文件路径过长")
}
